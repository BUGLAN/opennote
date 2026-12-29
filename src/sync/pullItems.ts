/** 下载：按计划把远端的改动写进本机（计划和记账见 `roundPlan.ts`、`commit.ts`）。 */

import { runBounded, splitBatches } from "./batching";
import { foldersToAlign } from "./caseRename";
import { notePendingPull } from "./pendingPull";
import { SyncProviderError, type ProviderReadResult } from "./provider-types";
import type { PlannedPull } from "./roundPlan";
import { recordChangedSinceScan, type RoundRun } from "./roundRun";

export async function pullItems(run: RoundRun): Promise<void> {
  const items = await alignFolders(run);
  if (items.length === 0) return;
  // ★ 先落盘、再写本机（整轮一次）：写完还没记账就退出时，下一次要靠它认出「本机那版就是拉下来的」。
  for (const item of items) notePendingPull(run.ledger, item.path, item.sha, diskPathOf(run, item.path));
  await run.persist();
  if (typeof run.provider.readMany !== "function" || items.length <= 1) {
    await runBounded(items, run.concurrency, (item) => pullOne(run, item));
    return;
  }
  /*
   * ★ **批量取**：把多条合成一个请求。请求数 = 文件数时，吞吐被**往返延迟**钉死（实测 555 篇要 555 次往返），
   * 批量之后 12 个请求就够，限流压力也小了一个数量级。
   *
   * 分批按**字节**，不只按条数；大文件单独取（二进制直传，不经 base64，也不拖累别人）：以前一批固定 50 条，
   * 碰上一篇 1.4 MB 的笔记，慢线路 30 秒内传不完 ⇒ 整批超时 ⇒ 整轮失败重来。
   * 不知道大小的（从变更得知的）按小文件算 —— 多半是刚改的几篇，
   * 真碰上大的，传输层的「无进展才超时」也能让它传完。
   */
  const { chunks, singles } = splitBatches(items, (item) => item.size ?? 0);
  if (singles.length > 0) run.log("pull", { large: singles.length });
  // 先小后大：几百篇小笔记先落地，界面上先「有东西」，大文件慢慢来。
  await runBounded(chunks, run.concurrency, (chunk) => pullChunk(run, chunk));
  // 大文件同时只取两个：它们拼的是带宽，不是往返，并发开大只会让每一个都更慢。
  await runBounded(singles, Math.min(2, run.concurrency), (item) => pullOne(run, item));
}

/** 新文件要落进的目录先核对大小写写法；没改成的目录，里面的这一轮都不写。返回可以写的。 */
async function alignFolders(run: RoundRun): Promise<PlannedPull[]> {
  const { plan, deps } = run;
  let items = plan.download;
  if (deps.alignLocalFolderCase === undefined) return items;
  const fresh = items.filter((item) => !plan.local.has(item.path)).map((item) => item.path);
  for (const dir of foldersToAlign(fresh, new Set([...plan.local.keys(), ...plan.unreadable]))) {
    try {
      await deps.alignLocalFolderCase(dir);
    } catch (error) {
      // 目录没改成：里面的先不写，写进去会落在旧写法的目录里、被当成本机改了名。
      const inside = (item: PlannedPull): boolean => item.path.startsWith(`${dir}/`);
      for (const item of items.filter(inside)) run.fail(item.path, "pull", error);
      items = items.filter((item) => !inside(item));
    }
  }
  return items;
}

/** 这一条写下去之后，在磁盘上叫什么。 */
function diskPathOf({ plan }: RoundRun, path: string): string {
  return plan.local.has(path) ? path : plan.spellOnDisk(path);
}

/** 取到的比计划里的又新了：真正要写的是取到的这一版，改记它，写之前再落一次盘。一批最多一次，平时不发生。 */
async function noteReadVersions(run: RoundRun, reads: readonly [PlannedPull, ProviderReadResult | null][]): Promise<void> {
  let changed = false;
  for (const [{ path }, read] of reads) {
    if (read !== null && notePendingPull(run.ledger, path, read.hash, diskPathOf(run, path))) changed = true;
  }
  if (changed) await run.persist();
}

/** 单独取一条并落地；取不到（只关它自己的错）记进清单。 */
async function pullOne(run: RoundRun, item: PlannedPull): Promise<void> {
  let read: ProviderReadResult | null;
  try {
    read = await run.provider.read(run.deps.didOf(item.path));
  } catch (error) {
    run.fail(item.path, "pull", error);
    return;
  }
  await noteReadVersions(run, [[item, read]]);
  await writePulled(run, item, read);
}

/**
 * 取一批并落地。
 *
 * 只有「这个端点不可用」才退：404（老服务端没有它）逐条退回；413 / 400（整批太大、某一条不合法）对半拆，
 * 拆到单条仍不行才走 `read()`，拿到它自己的错误。
 * ★ **429 / 网络错误不能退化成逐条读**：一次「等 30 秒就好」会被放大成 50 个请求，每一个又各自撞 429。
 * 其余如实抛，交给调度器按退避重试整轮。
 */
async function pullChunk(run: RoundRun, items: PlannedPull[]): Promise<void> {
  const dids = items.map((item) => run.deps.didOf(item.path));
  let results: Map<string, ProviderReadResult>;
  try {
    results = await run.provider.readMany!(dids);
  } catch (error) {
    const status = error instanceof SyncProviderError ? error.status : null;
    if (status === 404) {
      run.log("pull", { batchFailed: true, reason: error instanceof Error ? error.message : String(error) });
      for (const item of items) await pullOne(run, item);
      return;
    }
    if (status !== 413 && status !== 400) throw error;
    if (items.length === 1) {
      run.log("pull", { batchFailed: true, reason: status === 413 ? "single item too large" : "single item rejected" });
      await pullOne(run, items[0]!);
      return;
    }
    run.log("pull", { batchSplit: items.length });
    const middle = Math.ceil(items.length / 2);
    await pullChunk(run, items.slice(0, middle));
    await pullChunk(run, items.slice(middle));
    return;
  }
  const reads = items.map((item, index): [PlannedPull, ProviderReadResult | null] => [item, results.get(dids[index]!) ?? null]);
  await noteReadVersions(run, reads);
  for (const [item, read] of reads) await writePulled(run, item, read);
}

/** 把取到的一条写进本机。 */
async function writePulled(run: RoundRun, item: PlannedPull, read: ProviderReadResult | null): Promise<void> {
  const { path } = item;
  if (read === null) {
    run.record({ type: "vanished", path });
    run.log("pull", { path, vanished: true });
    run.finish();
    return;
  }
  try {
    const written = await run.deps.writeLocal(path, read.bytes, run.plan.local.get(path)?.hash ?? null);
    if (!written.applied) {
      recordChangedSinceScan(run, path, item.sha, written.currentHash);
      run.finish();
      return;
    }
    const diskPath = diskPathOf(run, path);
    // 远端这一版以**视图里的**为准：读的时候若又前进了，下一轮会再看见那次变更。
    run.record({ type: "pulled", path, localHash: written.hash, remote: { hash: item.sha, rev: read.rev }, ...(diskPath === path ? {} : { diskPath }) });
    run.log("pull", { path, bytes: read.bytes.byteLength });
    run.finish();
  } catch (error) {
    run.fail(path, "pull", error);
  }
}
