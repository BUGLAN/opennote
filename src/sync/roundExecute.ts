/**
 * 一轮的第三步：照着计划逐条做，每一条都返回结果（`ItemOutcome`）。
 *
 * 顺序：比正文（只差格式的不算冲突）→ 推送 → 远端删除 → 下载 → 本机删除。
 *
 * 单条失败只影响它自己；影响所有文件的错误（断网、要重新登录、账本写不进去）终止整轮。
 * 已经写到远端 / 磁盘上的不会回滚（那是 CouchDB 的 revision tree 的职责，§6.1 L1），引擎不假装自己有事务 ——
 * 所以每做完一条就立刻记账（`recordOutcome`），中断在哪里都接得上。
 */

import { DEFAULT_SYNC_CONCURRENCY, runBounded } from "./batching";
import { recordOutcome, type ItemOutcome } from "./commit";
import { guardDeletions, movedAway, settlePendingDeletions } from "./deletionGuard";
import { compareFormatting } from "./formatOnly";
import { isItemError, itemFailure, SyncRoundError } from "./itemFailures";
import { pullItems } from "./pullItems";
import { deleteRemoteItems, pushItems } from "./pushItems";
import type { RoundPlan } from "./roundPlan";
import { recordChangedSinceScan, type RoundRun } from "./roundRun";
import type { SyncOnceInput } from "./roundTypes";

export interface ExecuteResult {
  /** 每一条的结果，按完成的先后。 */
  outcomes: ItemOutcome[];
  /** 删除保护拦下的（拉取侧）。 */
  heldPullDeletes: string[];
  heldMessage: string | null;
}

/** `unknownHashes` = 远端有、但认不出路径的那些的内容标识（见 `movedAway`）。 */
export async function executePlan(input: SyncOnceInput, plan: RoundPlan, unknownHashes: readonly string[]): Promise<ExecuteResult> {
  const { ledger, deps } = input;
  const outcomes: ItemOutcome[] = [];
  const now = input.now ?? (() => Date.now());
  const log = deps.log ?? (() => undefined);
  // 规划完成后总数即确定。冲突不计入（它们不会被引擎动）。
  const total = plan.push.length + plan.deleteRemote.length + plan.download.length + plan.deleteLocal.length + plan.suspendedDeletes.length;
  let done = 0;
  const run: RoundRun = {
    provider: input.provider,
    deps,
    ledger,
    plan,
    concurrency: Math.max(1, Math.floor(input.concurrency ?? DEFAULT_SYNC_CONCURRENCY)),
    now,
    log,
    record: (outcome) => {
      recordOutcome(ledger, outcome, now());
      outcomes.push(outcome);
    },
    finish: (count = 1) => {
      done += count;
      input.onProgress?.({ done, total });
    },
    fail: (path, stage, error, hash) => {
      if (!isItemError(error)) throw error;
      run.record({ type: "failed", failure: itemFailure(path, stage, error, hash) });
      log("error", { path, stage, message: error instanceof Error ? error.message : String(error) });
      run.finish();
    },
    persist: async () => {
      try {
        await input.persistLedger?.();
      } catch (error) {
        throw new SyncRoundError(error);
      }
    },
    skipPush: input.skipPush ?? (() => null),
  };
  run.finish(0);

  await compareConflicts(run);
  await pushItems(run);
  await deleteRemoteItems(run);
  await pullItems(run);
  const { ran, held, message } = await deleteLocalItems(run, unknownHashes);
  // 被 `truncated` 挂起的删除也在计划里：它们不会被引擎动，但要计入"已处理"（L3）。
  if (plan.suspendedDeletes.length > 0) run.finish(plan.suspendedDeletes.length);

  const failed = new Set(outcomes.flatMap((item) => (item.type === "failed" && item.failure.stage === "pull" ? [item.failure.path] : [])));
  settlePendingDeletions(ledger, {
    held: { push: plan.heldPushDeletes, pull: held },
    unfinished: { push: plan.deleteRemote.filter((path) => plan.confirmedDeletes.has(path)), pull: ran },
    // 要从云端拿回来而没拿成的（没写进本机，或者本机那份读不出来）：下一轮再试。
    restoreAgain: plan.restoring.filter((path) => failed.has(path) || plan.unreadable.has(path)),
    unknown: (path) => plan.scanIncomplete || plan.truncated || plan.unreadable.has(path),
  });
  return { outcomes, heldPullDeletes: held, heldMessage: message ?? plan.heldMessage };
}

/**
 * ★ **仅格式不同 ⇒ 按「已同步」处理**（BOM / 换行符 / 末尾空行）。
 *
 * 两台设备各自保存时行尾可能不同（Windows 记事本写 CRLF、编辑器写 LF），于是被判成「两边都改了」，
 * 用户点开对比却**完全一样**。处置方式不是「忽略」而是**在账本里收敛**：把本机标识与远端标识配成一对，
 * 下一轮两边都「没变」，自然不会再撞。**不改写本地** —— 「采用远端字节」会把另一台设备的换行风格
 * 强加给本机（真机：309 篇笔记在 git 里全部变成「已修改」）。
 */
async function compareConflicts(run: RoundRun): Promise<void> {
  await runBounded(run.plan.compare, 4, async (conflict) => {
    const { path } = conflict;
    const verdict = await compareFormatting(run.provider, run.deps, path);
    if (verdict.same) {
      run.record({ type: "settled", path, localHash: conflict.localId!, remote: verdict.remote });
      run.log("conflict", { path, formattingOnly: true });
      return;
    }
    run.record({ type: "conflict", during: "compare", conflict, formatChecked: verdict.checked });
    run.log("conflict", { path, reason: conflict.kind });
  });
}

/** 远端删了、本机没动过的：过一遍删除保护，再把笔记移进回收站。改名留下的旧文件不进，直接删。 */
async function deleteLocalItems(run: RoundRun, unknownHashes: readonly string[]): Promise<{ ran: string[]; held: string[]; message: string | null }> {
  const { plan, ledger } = run;
  if (plan.deleteLocal.length === 0) return { ran: [], held: [], message: null };
  // 这时账本里已经有这一轮拉下来的新文件了：删除项的内容若在里面，就是改名，不是删除。
  const deletes = { paths: plan.deleteLocal, ledger, local: [...plan.local.values()], fresh: plan.freshFromRemote };
  const moved = movedAway({ ...deletes, unknown: unknownHashes });
  const verdict = guardDeletions({
    side: "pull",
    ...deletes,
    confirmed: plan.confirmedDeletes,
    totalKnown: plan.totalKnown,
  });
  if (verdict.held.length > 0) {
    run.finish(verdict.held.length);
    run.log("guard", { blockedDeletes: verdict.held.length, totalKnown: plan.totalKnown, side: "pull" });
  }
  for (const path of verdict.run) {
    try {
      const removed = await run.deps.removeLocal(path, plan.local.get(path)?.hash ?? null, moved.has(path) ? "delete" : "trash");
      if (removed.applied) {
        run.record({ type: "removed", side: "local", path, ...(removed.trashPath === undefined ? {} : { trashPath: removed.trashPath }) });
        run.log("delete", { path, trashed: removed.trashPath !== undefined });
      } else {
        recordChangedSinceScan(run, path, null, removed.currentHash);
      }
      run.finish();
    } catch (error) {
      run.fail(path, "delete-local", error);
    }
  }
  return { ran: verdict.run, held: verdict.held, message: verdict.held.length > 0 ? verdict.message : null };
}
