/** 一轮里怎么发请求：并发上限、怎么分批。上传下载共用。 */

/**
 * 默认并发度。
 *
 * 8 → **4**（2026-10-22）：并发 8 在 RTT≈190ms 时能打出 **28~43 请求/秒**，
 * 而服务端的账号桶是「每分钟」给的 —— 客户端自己就把桶打空了，然后整批 429、
 * 整批停在 `Retry-After` 上。真正的速率控制现在在 `http.ts` 的限速器里
 * （默认 12/秒），并发只需要**盖住往返延迟**：12 × 0.19s ≈ 2.3，取 4 有富余。
 */
export const DEFAULT_SYNC_CONCURRENCY = 4;

/**
 * 一次批量取多少条正文（见 `/v1/files`）。
 *
 * 50 是折中：再大就会让单条响应被 base64 撑到几 MB（大附件场景），
 * 而再小就回到了「请求数接近文件数」。
 */
export const PULL_BATCH_SIZE = 50;

/** 一批正文的原始字节上限（base64 之后约 ×1.33）。慢线路上一批要能在几秒内传完。 */
export const PULL_BATCH_BYTES = 512 * 1024;

/** 超过这个大小的单条不进批量，走 `read()` 单独取（二进制直传，不经 base64）。 */
export const PULL_SINGLE_BYTES = 256 * 1024;

/**
 * 要推的不超过这个数，就照旧一篇一个请求：并发本来就能一起发完，批量省不出时间。
 * 等于默认并发数。
 */
export const PUSH_BATCH_MIN = 4;

/** 分批：大文件单独走；其余按「≤ PULL_BATCH_SIZE 条且 ≤ PULL_BATCH_BYTES 字节」装批。上传下载共用。 */
export function splitBatches<T>(items: readonly T[], sizeOf: (item: T) => number): { chunks: T[][]; singles: T[] } {
  const singles: T[] = [];
  const chunks: T[][] = [];
  let current: T[] = [];
  let currentBytes = 0;
  for (const item of items) {
    const size = sizeOf(item);
    if (size > PULL_SINGLE_BYTES) {
      singles.push(item);
      continue;
    }
    if (current.length > 0 && (current.length >= PULL_BATCH_SIZE || currentBytes + size > PULL_BATCH_BYTES)) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return { chunks, singles };
}

/**
 * **有界并发**跑一批条目：同一时刻最多 `limit` 个 worker 在飞，每条只被处理一次。
 *
 * 为什么不用 `Promise.all(items.map())`：那会把整批同时发出去。500 篇笔记
 * 一次性打 500 个请求，撞上服务端的账号限流（120/分钟）只会换来一片 429。
 *
 * 为什么安全：JS 单线程 + 每个 worker 的「读账本 → 写账本」之间**没有 await**
 * （写账本发生在响应回来之后的同步代码里），所以不会有两个 worker 同时改同一条。
 */
export async function runBounded<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  const width = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  /** 第一个失败（只留第一个：后面的是它的连锁反应，报出来只会淹没根因）。 */
  let failure: unknown = null;

  /*
   * ★★ 失败时**先收尾、再抛出**（M7）。
   *
   * 旧实现是 `Promise.all`：任何一个 worker 抛错就**立刻** reject，而其余 worker
   * 还在飞（它们甚至会继续领取新条目）。调用方（runner）看到 reject 就认为「这一轮结束了」，
   * 于是下一轮同步与上一轮的僵尸 worker **并发改同一个账本和同一批文件** ——
   * 账本记录与磁盘内容错位，症状是「拉下来的内容闪回旧版」。
   *
   * 现在：记下第一个错误、**停止领取新条目**、等所有 worker 收尾，最后才抛。
   * 「这一轮结束」的定义因此变成「所有 worker 都已经停下来」。
   */
  const workers = Array.from({ length: width }, async () => {
    for (;;) {
      if (failure !== null) return;
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      try {
        await worker(items[index]!, index);
      } catch (error) {
        if (failure === null) failure = error;
        return;
      }
    }
  });
  // workers 自己吞掉了错误（记在 `failure` 里），所以这里不会提前 reject。
  await Promise.all(workers);
  if (failure !== null) throw failure;
}
