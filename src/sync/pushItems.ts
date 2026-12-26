/** 推送和远端删除：按计划把本机的改动写到远端（计划和记账见 `roundPlan.ts`、`commit.ts`）。 */

import { PUSH_BATCH_MIN, runBounded, splitBatches } from "./batching";
import { compareFormatting } from "./formatOnly";
import { isItemError } from "./itemFailures";
import { confirmPendingPush, forgetPendingPush, isOwnPendingPush, notePendingPush } from "./pendingPush";
import { SyncProviderError, type ProviderPutInput, type ProviderPutOutcome, type SyncProvider } from "./provider-types";
import type { PlannedPush } from "./roundPlan";
import type { RoundRun } from "./roundRun";

type DeleteResult = Awaited<ReturnType<SyncProvider["delete"]>>;

export async function pushItems(run: RoundRun): Promise<void> {
  const { provider, plan, ledger, concurrency } = run;
  const items: PlannedPush[] = [];
  for (const item of plan.push) {
    const { path, hash } = item.file;
    const skip = run.skipPush(path, hash);
    if (skip === null) {
      notePendingPush(ledger, path, hash);
      items.push(item);
      continue;
    }
    run.record(
      skip.reason === "refused"
        ? { type: "failed", failure: { path, stage: "push", message: skip.message, retryable: false, hash } }
        : { type: "rejected", rejected: { path, hash, reason: skip.reason, message: skip.message } },
    );
    run.finish();
  }
  if (items.length === 0) return;
  // ★ 先落盘、再发请求：响应丢了 / 中途关窗时，下一次要靠它认出「远端那版就是自己推的」。
  await run.persist();

  /*
   * **有界并发**：一次一个请求的话，吞吐被单次往返（实测 p50 ≈ 190ms）钉死在 ~5 篇/秒；
   * 开太大又只会换来一片 429（服务端按账号限流）。
   */
  if (typeof provider.putMany !== "function" || items.length <= PUSH_BATCH_MIN) {
    await runBounded(items, concurrency, (item) => pushOne(run, item));
    return;
  }
  // 只改了大小写的改名要先删旧名再推新名，不进批量。
  const { chunks, singles } = splitBatches(items.filter((item) => item.renamedFrom === undefined), (item) => item.file.bytes);
  // 先小后大，大文件同时只传两个：与下载同一个理由。
  await runBounded(chunks, concurrency, (chunk) => pushChunk(run, chunk));
  await runBounded(items.filter((item) => item.renamedFrom !== undefined), concurrency, (item) => pushOne(run, item));
  await runBounded(singles, Math.min(2, concurrency), (item) => pushOne(run, item));
}

/** 服务端明确不收 / 本机读不出来：没有写进去，不算「没确认」。 */
function failPush(run: RoundRun, { file }: PlannedPush, error: unknown): void {
  if (isItemError(error)) forgetPendingPush(run.ledger, file.path, file.hash);
  run.fail(file.path, "push", error, file.hash);
}

/** CAS 依据 = 上次同步时**远端**那一版；`null` 表示本地认为远端还没有这一条。 */
function baseHashOf(run: RoundRun, path: string): string | null {
  return run.ledger.files[path]?.remoteHash ?? null;
}

/** 读出要发的那一份；读不出来记到它自己头上，返回 `null`。 */
async function readPush(run: RoundRun, item: PlannedPush): Promise<ProviderPutInput | null> {
  const { path, hash } = item.file;
  try {
    const bytes = await run.deps.readLocal(path);
    return { did: run.deps.didOf(path), bytes, hash, baseHash: baseHashOf(run, path) };
  } catch (error) {
    failPush(run, item, error);
    return null;
  }
}

async function pushOne(run: RoundRun, item: PlannedPush): Promise<void> {
  // 先读出内容再动远端：读不出来时，旧名不能先被删掉。
  const put = await readPush(run, item);
  if (put === null) return;
  if (item.renamedFrom !== undefined) {
    let removed: boolean;
    try {
      removed = await removeRenamedRemote(run, item.renamedFrom, item);
    } catch (error) {
      failPush(run, item, error);
      return;
    }
    if (!removed) {
      run.finish();
      return;
    }
  }
  await settlePush(run, item, put);
}

/** 发一批；整批被拒（太大 / 形状不对）就对半拆，拆到单条走 `put` 拿到它自己的原因。 */
async function pushChunk(run: RoundRun, items: PlannedPush[]): Promise<void> {
  const batch: { item: PlannedPush; put: ProviderPutInput }[] = [];
  for (const item of items) {
    const put = await readPush(run, item);
    if (put !== null) batch.push({ item, put });
  }
  if (batch.length === 0) return;
  let outcomes: ProviderPutOutcome[];
  try {
    outcomes = await run.provider.putMany!(batch.map((entry) => entry.put));
  } catch (error) {
    if (!(error instanceof SyncProviderError)) throw error;
    if (error.status === 413 || error.status === 400) {
      if (batch.length === 1) return settlePush(run, batch[0]!.item, batch[0]!.put);
      run.log("push", { batchSplit: batch.length });
      const middle = Math.ceil(batch.length / 2);
      await pushChunk(run, batch.slice(0, middle).map((entry) => entry.item));
      return pushChunk(run, batch.slice(middle).map((entry) => entry.item));
    }
    // 只读成员：整批都是同一个答复，不用再逐条去问。
    if (!isItemError(error)) throw error;
    outcomes = batch.map(() => ({ error }));
  }
  // 某一条撞上影响全局的错误（例如 5xx）时，先把同一批里已经写成的记完账，再抛。
  let fatal: { error: unknown } | null = null;
  for (const [index, { item, put }] of batch.entries()) {
    try {
      await settlePush(run, item, put, outcomes[index]!);
    } catch (error) {
      fatal ??= { error };
    }
  }
  if (fatal !== null) throw fatal.error;
}

/** 处理一条的答复。`answered` = 批量里已经拿到的结果；没给就现在单独发。 */
async function settlePush(run: RoundRun, item: PlannedPush, put: ProviderPutInput, answered?: ProviderPutOutcome): Promise<void> {
  const { provider, ledger } = run;
  const { file } = item;
  const { path } = file;
  let result: Awaited<ReturnType<SyncProvider["put"]>>;
  try {
    if (answered !== undefined && "error" in answered) throw answered.error;
    result = answered ?? (await provider.put(put));
    const current = "conflict" in result ? result.conflict.current : null;
    if (current !== null && current.hash !== file.hash && isOwnPendingPush(ledger, path, current.hash)) {
      // 409 撞上的是**自己**上一次推的（那次没等到响应）：以它为基准再推一次。
      confirmPendingPush(ledger, path, current, run.now());
      notePendingPush(ledger, path, file.hash);
      await run.persist();
      run.log("push", { path, confirmedLate: 1 });
      result = await provider.put({ ...put, baseHash: current.hash });
    }
  } catch (error) {
    /*
     * ★ 413（空间满了 / 单个文件太大）只是**这一条**上不去：记下来、接着推别的。
     * 以前它会让整轮失败 —— 排在它后面的文件也永远推不上去，而状态栏只显示「同步出错了」。
     */
    if (error instanceof SyncProviderError && error.status === 413) {
      forgetPendingPush(ledger, path, file.hash);
      const reason = error.serverCode === "too-large" ? "too-large" : "quota";
      run.record({ type: "rejected", rejected: { path, hash: file.hash, reason, message: error.message } });
      run.log("push", { path, rejected: error.serverCode ?? "413" });
      run.finish();
      return;
    }
    failPush(run, item, error);
    return;
  }
  if ("conflict" in result) {
    await settlePushConflict(run, item, result.conflict.current);
  } else {
    run.record({ type: "pushed", path, localHash: file.hash, remote: result });
    run.log("push", { path, bytes: file.bytes });
  }
  run.finish();
}

/**
 * 远端在我们看过之后前进了。**不重试、不强推**（§6.1 L2：两份都留着，让用户裁决）。
 *
 * ★★ **绝不把 CAS 依据前移到远端当前值**（这正是 H1 的成因）：一旦前移，下一轮 `If-Match` 恰好命中，
 * 本地那一版就**静默覆盖**掉对方的修改（红线 5）。远端当前值只进视图和冲突标记。
 */
async function settlePushConflict(run: RoundRun, { file }: PlannedPush, current: { hash: string; rev: string } | null): Promise<void> {
  const { path } = file;
  /*
   * ★ **伪冲突**：两边都改了，但**改成了同一份内容**（一台设备把另一台原样抄了一遍，
   * 或者同时把同一个开关拨到同一边）。站在用户角度这就是「已经同步好了」。
   */
  if (current?.hash === file.hash) {
    run.record({ type: "settled", path, localHash: file.hash, remote: current });
    run.log("push", { path, redundant: true });
    return;
  }
  // 推送这一侧也要认「只差格式」，否则「各有一份、只差 CRLF/LF」的文件点开一看「差 0 行」。
  const verdict = current === null ? null : await compareFormatting(run.provider, run.deps, path);
  if (verdict?.same === true) {
    run.record({ type: "settled", path, localHash: file.hash, remote: verdict.remote });
    run.log("push", { path, formattingOnly: true });
    return;
  }
  run.record({
    type: "conflict",
    during: "push",
    conflict: { path, kind: "both-modified", localId: file.hash, remoteId: current?.hash ?? null },
    current,
    formatChecked: verdict?.checked === true,
  });
  run.log("push", { path, conflict: true });
}

/* ------------------------------------------------ 远端删除（本地删了 → 墓碑） */

/** 在远端删一条（留墓碑）。最后一次推送其实成功了、只是没等到响应时，以它为基准再删一次。 */
async function removeRemote(run: RoundRun, path: string): Promise<DeleteResult> {
  const remove = (): Promise<DeleteResult> => run.provider.delete({ did: run.deps.didOf(path), baseHash: baseHashOf(run, path) });
  const result = await remove();
  const unconfirmed = "conflict" in result ? result.conflict.current : null;
  if (unconfirmed === null || !isOwnPendingPush(run.ledger, path, unconfirmed.hash)) return result;
  confirmPendingPush(run.ledger, path, unconfirmed, run.now());
  return remove();
}

/**
 * 本机改了大小写的那一条：推新名之前先删远端旧名。
 *
 * 远端旧名在我们看过之后又被别人改过 ⇒ 返回 false：两个名字都留着、列为碰撞，新名也不推。
 */
async function removeRenamedRemote(run: RoundRun, from: string, { file }: PlannedPush): Promise<boolean> {
  const result = await removeRemote(run, from);
  if ("conflict" in result) {
    const { current } = result.conflict;
    const kind = "case-fold-collision" as const;
    run.record({ type: "conflict", during: "push", conflict: { path: from, kind, localId: null, remoteId: current?.hash ?? null }, current });
    run.record({ type: "conflict", during: "push", conflict: { path: file.path, kind, localId: file.hash, remoteId: null } });
    run.log("delete", { path: from, renamedTo: file.path, conflict: true });
    return false;
  }
  run.record({ type: "removed", side: "remote", path: from });
  run.log("delete", { path: from, renamedTo: file.path, remote: true });
  return true;
}

/**
 * `planPush().deleted` 的判据是「**账本里有**（我们物化过它）、**本地扫描里没有**」，
 * 所以只可能是「用户删了我们管着的这一条」。不发墓碑，另一端永远不会知道文件被删了 ——
 * §6.4 规则 3 说的正是「丢掉一个 delete 会让文件复活」。
 */
export async function deleteRemoteItems(run: RoundRun): Promise<void> {
  await runBounded(run.plan.deleteRemote, run.concurrency, async (path) => {
    let result: DeleteResult;
    try {
      result = await removeRemote(run, path);
    } catch (error) {
      run.fail(path, "delete-remote", error);
      return;
    }
    if ("conflict" in result) {
      // 本地删了、远端又改了 ⇒ **不删、不重试**，交给用户裁决。
      const { current } = result.conflict;
      run.record({
        type: "conflict",
        during: "push",
        conflict: { path, kind: "deleted-locally-modified-remotely", localId: null, remoteId: current?.hash ?? null },
        current,
      });
      run.log("delete", { path, conflict: true });
    } else {
      const gone = "gone" in result;
      run.record({ type: "removed", side: "remote", path, ...(gone ? { gone } : {}) });
      run.log("delete", { path, remote: true, ...(gone ? { gone } : {}) });
    }
    run.finish();
  });
}
