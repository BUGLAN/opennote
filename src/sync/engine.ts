/**
 * `SyncEngine` —— **一次同步**的编排。每一轮都走同一条路，四步各在一个文件里：
 *
 * | 步骤 | 文件 | 碰什么 |
 * | --- | --- | --- |
 * | 1. 取远端视图（路径 → 哈希、修订号，永远是完整的） | `remoteView.ts` | 只读远端 |
 * | 2. 账本 + 本机扫描 + 远端视图 → 计划 | `roundPlan.ts` | 什么都不碰（纯函数） |
 * | 3. 逐条执行，返回每一条的结果 | `roundExecute.ts` | 远端、本机磁盘 |
 * | 4. 记账、推进游标 | `commit.ts` | 账本、游标 |
 *
 * 远端没变、变了几条、要列整棵树，只影响第 1 步的视图**怎么来**；之后没有分支。
 *
 * ## 它做什么、不做什么
 *
 * | 做 | 不做（明确交给别人） |
 * | --- | --- |
 * | 三方 diff（账本 + 本地现状 + 远端视图） | **决定谁赢** —— 两边都改就**列出**，由用户裁决（§6.1 L2） |
 * | 按计划调 provider（`tree`/`changes`/`read`/`put`/`delete`/`checkpoint`） | 读写本地文件（由 `deps` 提供的回调做） |
 * | 记账本（基线、远端视图、冲突标记） | 落盘账本、刷新 UI（由调用方做，见 `runner.ts` 的 `onSynced`） |
 * | 删除保护阈值、`truncated` 挂起 | 产生任何**同步语义**以外的协议（红线 2） |
 *
 * ## 红线 2 在这里怎么体现
 *
 * **引擎不产生任何版本语义**：`rev` 是 provider 给的、游标是 provider 给的、冲突判定靠
 * **标识比较**。它没有「自增版本号」、没有「谁赢的算法」、没有「检查点自建格式」。
 *
 * ## 为什么不「自动合并」
 *
 * §6.1 明确裁决：**默认只报不猜**。自动合并只在「纯文本 + 用户显式点击」时才允许，
 * **绝不默认开启、绝不后台自动执行**。引擎的默认行为是：把两边的标识都留下，交给上层弹对话框。
 *
 * ## E2EE 无关性
 *
 * 引擎只比较**标识字符串**：明文模式是内容 sha256，E2EE 是 `ehash`。变的只是 `deps.hashOf` 与 `deps.didOf`。
 */

import { recordCarriedFiles, type CaseRename } from "./caseRename";
import { adoptLedger, commitRound, type ItemOutcome } from "./commit";
import { isItemError, itemFailure, type ItemFailure } from "./itemFailures";
import { scanLocal, type LocalScan } from "./localScan";
import { askChanges, fetchRemoteView } from "./remoteView";
import { executePlan, type ExecuteResult } from "./roundExecute";
import { planRound, type PlanInput, type RoundPlan } from "./roundPlan";
import type { EngineConflict, SyncEngineDeps, SyncOnceInput, SyncOnceResult } from "./roundTypes";
import { renamePath, type SyncLedger } from "./state";

export type { EngineConflict, EngineLocalFile, LocalChanged, RejectedPush, SyncEngineDeps, SyncLogEvent, SyncOnceInput, SyncOnceResult } from "./roundTypes";

/** 列整棵树的一轮（首次同步、不带游标的调用）。 */
export async function syncOnce(input: SyncOnceInput): Promise<SyncOnceResult> {
  return syncOnceIncremental({ ...input, since: null });
}

/** 完整的一轮：四步做完。 */
export async function syncOnceIncremental(input: SyncOnceInput): Promise<SyncOnceResult> {
  return commitRound(await runRound(input), { provider: input.provider, ledger: input.ledger, log: input.deps.log });
}

/**
 * 前三步：到「逐条做完、逐条记好账」为止，**不推进游标**。返回的 `checkpoint` 是等着提交的那个。
 *
 * 会话单独用它：加密笔记本一轮里可能要跑两遍（学到新路径后补一次），两遍都做完才提交（见 `session.ts`）。
 *
 * 中途抛异常时，已经写下去的远端数据和本机文件不会回滚，账本里也已经逐条记好；游标没有动，下一轮接着做。
 */
export async function runRound(input: SyncOnceInput): Promise<SyncOnceResult> {
  const { deps, ledger } = input;
  const ignoreCache = new Map<string, boolean>();
  const ignored = (path: string): boolean => {
    let value = ignoreCache.get(path);
    if (value === undefined) ignoreCache.set(path, (value = deps.isIgnored?.(path) ?? false));
    return value;
  };

  // 1. 远端视图
  const changes = await askChanges(input);
  let scan = await scanLocal(deps);
  const remote = await fetchRemoteView(input, changes, scan.files.map((file) => file.path));

  // 2. 计划（别的设备只改了大小写的，本机先跟着改名，再按改完的样子算一次）
  const planning: PlanInput = { ledger, scan, remote, ignored, now: (input.now ?? Date.now)(), canFollowRenames: deps.renameLocalCase !== undefined };
  let plan = planRound(planning);
  let follow: FollowedRenames = { followed: [], stalled: [], recasedPaths: [] };
  if (plan.step === "follow-renames") {
    adoptLedger(ledger, plan.ledger);
    ({ follow, scan } = await followRenames(plan.renames, scan, ledger, deps));
    plan = planRound({ ...planning, scan, canFollowRenames: false, stalledRenames: follow.stalled });
  }
  if (plan.step !== "run") throw new Error("改名之后又要改名"); // `canFollowRenames: false` 时不会发生
  adoptLedger(ledger, plan.ledger);
  for (const { kind, detail } of plan.logs) deps.log?.(kind, detail);

  // 3. 执行
  const done = await executePlan(input, plan, Object.values(remote.unknown));

  const failures = [...scan.failed, ...follow.stalled.map((item) => item.failure)];
  const result = summarize(plan, done, follow, failures);
  const incomplete = plan.pullIncomplete || done.outcomes.some((item) => item.type === "failed" && (item.failure.stage === "pull" || item.failure.stage === "delete-local"));
  // 有没完成的拉取或删除：游标停在原地，下一轮还能从同一批变更里看到它们。
  if (incomplete) deps.log?.("checkpoint", { held: true });
  return {
    ...result,
    ledger,
    appliedPaths: result.appliedPaths.map((path) => ledger.diskPaths?.[path] ?? path),
    treeTruncated: remote.truncated,
    unknownDids: Object.keys(remote.unknown),
    resynced: remote.resynced,
    checkpoint: incomplete ? null : remote.cursor || null,
  };
}

interface FollowedRenames {
  followed: CaseRename[];
  /** 本机没改成名的：这一轮两个名字都不动，下一轮再试。 */
  stalled: (CaseRename & { failure: ItemFailure })[];
  /** 跟着改名之后，本机多出来和不见了的路径（目录整个改名时不止 `followed` 那几条）。 */
  recasedPaths: string[];
}

/** 别的设备只改了大小写：本机的文件和账本跟着改名，然后重新扫描。 */
async function followRenames(
  renames: readonly CaseRename[],
  scan: LocalScan,
  ledger: SyncLedger,
  deps: SyncEngineDeps,
): Promise<{ follow: FollowedRenames; scan: LocalScan }> {
  const pathsOf = (one: LocalScan): Set<string> => new Set([...one.files, ...one.failed].map((file) => file.path));
  const before = pathsOf(scan);
  const followed: CaseRename[] = [];
  const stalled: FollowedRenames["stalled"] = [];
  for (const { from, to } of renames) {
    try {
      await deps.renameLocalCase!(ledger.diskPaths?.[from] ?? from, to);
    } catch (error) {
      if (!isItemError(error)) throw error;
      stalled.push({ from, to, failure: itemFailure(to, "pull", error) });
      deps.log?.("error", { path: to, stage: "pull", renamedFrom: from, message: error instanceof Error ? error.message : String(error) });
      continue;
    }
    followed.push({ from, to });
    delete ledger.diskPaths?.[from];
    renamePath(ledger, from, to);
    delete ledger.files[to]!.pendingConflict;
    deps.log?.("pull", { path: to, renamedFrom: from });
  }
  const rescan = await scanLocal(deps);
  const after = pathsOf(rescan);
  recordCarriedFiles(ledger, before, after);
  const recasedPaths = [...[...before].filter((path) => !after.has(path)), ...[...after].filter((path) => !before.has(path))];
  return { follow: { followed, stalled, recasedPaths }, scan: rescan };
}

/** 逐条结果 → 给界面和「最近同步」看的一份汇总。 */
function summarize(
  plan: RoundPlan,
  done: ExecuteResult,
  { followed, recasedPaths }: FollowedRenames,
  scanFailures: readonly ItemFailure[],
): Omit<SyncOnceResult, "ledger" | "treeTruncated" | "unknownDids" | "resynced" | "checkpoint"> {
  const of = <T extends ItemOutcome["type"]>(type: T): Extract<ItemOutcome, { type: T }>[] =>
    done.outcomes.filter((item): item is Extract<ItemOutcome, { type: T }> => item.type === type);
  const removedItems = (side: "local" | "remote") => of("removed").filter((item) => item.side === side && item.gone !== true);
  const removed = (side: "local" | "remote"): string[] => removedItems(side).map((item) => item.path);
  const trashed = removedItems("local").flatMap((item) => (item.trashPath === undefined ? [] : [item.trashPath]));
  const conflictsDuring = (during: "compare" | "push" | "pull"): EngineConflict[] => of("conflict").filter((item) => item.during === during).map((item) => item.conflict);

  const pushedPaths = of("pushed").map((item) => item.path);
  const remoteDeletedPaths = removed("remote");
  const written = of("pulled").map((item) => item.path);
  // 跟着改了名、内容不用再下载的那几条：对用户来说同样是「收到了一次改名」。
  const pulledPaths = [...written, ...followed.map((item) => item.to).filter((path) => !written.includes(path))];
  const deletedLocal = removed("local");
  const deletedPaths = [...followed.map((item) => item.from), ...deletedLocal];
  return {
    pushed: pushedPaths.length,
    remoteDeleted: remoteDeletedPaths.length,
    pulled: pulledPaths.length,
    deleted: deletedPaths.length,
    pushedPaths,
    pulledPaths,
    deletedPaths,
    remoteDeletedPaths,
    appliedPaths: [...recasedPaths, ...written, ...deletedLocal, ...trashed],
    pushConflicts: conflictsDuring("push"),
    conflicts: [
      ...plan.collisions,
      // 并发比对的完成顺序不定；排一下让界面稳定。
      ...[...plan.conflicts, ...conflictsDuring("compare")].sort((a, b) => a.path.localeCompare(b.path)),
      ...plan.stillPending,
      ...conflictsDuring("pull"),
    ],
    suspendedDeletes: plan.suspendedDeletes,
    suspendedPushDeletes: plan.suspendedPushDeletes,
    scanIncomplete: plan.scanIncomplete,
    blockedDeletes: plan.heldPushDeletes.length + done.heldPullDeletes.length,
    deletionGuardMessage: done.heldMessage,
    rejectedPushes: of("rejected").map((item) => item.rejected),
    failures: [...scanFailures, ...of("failed").map((item) => item.failure)],
  };
}
