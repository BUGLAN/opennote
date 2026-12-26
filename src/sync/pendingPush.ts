/**
 * 「已经发出去、但还没确认」的推送。
 *
 * ## 为什么要记
 *
 * 推送成功与「账本记下它成功了」之间有一段空窗：响应丢了、推到一半切走笔记本、
 * 窗口被关掉。远端已经是我们发的那一版，账本却还停在上一版；用户接着写，下一次推送
 * 带着旧的 CAS 依据撞 409，于是报「两边都改过」—— 而「对方版本」就是自己刚推的那份。
 *
 * 所以发请求**之前**先把「要发的是哪一版」写进账本并落盘。以后看到远端恰好是这一版，
 * 就知道那次其实推成功了，以它为基准接着推新内容。
 *
 * ## 为什么连 `base` 一起记
 *
 * 一条记录只在「CAS 依据没变过」时有意义。依据一旦前移（拉取、裁决、另一次推送成功），
 * 远端再出现同样的内容就是**别人**改回去的，认成自己的会静默盖掉对方。
 * 带着 `base` 就不必要求每一处改账本的代码都记得来清它：对不上即作废。
 */

import type { ProviderTreeEntry } from "./provider-types";
import type { SyncLedger } from "./state";

/** 一条路径上还没确认的推送。 */
export interface PendingPush {
  /** 发出时的 CAS 依据（账本里的 `remoteHash`；远端还没有这一条时为 `null`）。 */
  base: string | null;
  /** 以这个依据发出去过的内容标识。连着几次都没等到响应时会有多个。 */
  hashes: string[];
}

function currentBase(ledger: SyncLedger, path: string): string | null {
  return ledger.files[path]?.remoteHash ?? null;
}

/** 发请求之前调：记下这一版。调用方负责在真正发出之前落盘。 */
export function notePendingPush(ledger: SyncLedger, path: string, hash: string): void {
  const base = currentBase(ledger, path);
  const all = (ledger.pendingPushes ??= {});
  const existing = all[path];
  if (existing === undefined || existing.base !== base) {
    all[path] = { base, hashes: [hash] };
    return;
  }
  if (!existing.hashes.includes(hash)) existing.hashes.push(hash);
}

/** 远端当前这一版，是不是我们自己发过、只是没等到确认的。 */
export function isOwnPendingPush(ledger: SyncLedger, path: string, remoteHash: string): boolean {
  const pending = ledger.pendingPushes?.[path];
  return pending !== undefined && pending.base === currentBase(ledger, path) && pending.hashes.includes(remoteHash);
}

/** 这条路径有定论了（推成功 / 判成冲突）：不再有「没确认」的推送。 */
export function clearPendingPush(ledger: SyncLedger, path: string): void {
  if (ledger.pendingPushes === undefined) return;
  delete ledger.pendingPushes[path];
  if (Object.keys(ledger.pendingPushes).length === 0) delete ledger.pendingPushes;
}

/** 服务端明确拒收了这一版（没有写进去）：只划掉它，更早没确认的仍然留着。 */
export function forgetPendingPush(ledger: SyncLedger, path: string, hash: string): void {
  const pending = ledger.pendingPushes?.[path];
  if (pending === undefined) return;
  pending.hashes = pending.hashes.filter((item) => item !== hash);
  if (pending.hashes.length === 0) clearPendingPush(ledger, path);
}

/** 还没确认的路径（E2EE 靠它把远端的 did 翻回路径：账本 `files` 里可能还没有这一条）。 */
export function pendingPushPaths(ledger: SyncLedger): string[] {
  return Object.keys(ledger.pendingPushes ?? {});
}

/** 把「远端已经是我们发的那一版」记成一次成功的推送。 */
export function confirmPendingPush(
  ledger: SyncLedger,
  path: string,
  remote: { hash: string; rev: string | null },
  context: { now: number; allocateBid: (path: string) => number },
): void {
  ledger.files[path] = {
    bid: ledger.files[path]?.bid ?? ledger.bids[path] ?? context.allocateBid(path),
    localHash: remote.hash,
    remoteHash: remote.hash,
    rev: remote.rev,
    imported: true,
    syncedAt: context.now,
  };
  clearPendingPush(ledger, path);
}

/**
 * 每轮比对之前，用这一轮看到的远端把没确认的推送对一遍。
 *
 * 必须在 `planPull` 之前：否则远端那一版（其实是自己推的）会先被判成「两边都改过」。
 * 依据已经变过的记录在这里清掉。
 */
export function settlePendingPushes(
  ledger: SyncLedger,
  remote: ReadonlyMap<string, Pick<ProviderTreeEntry, "hash" | "rev">>,
  context: { now: number; allocateBid: (path: string) => number; ignored: (path: string) => boolean },
): string[] {
  const confirmed: string[] = [];
  for (const [path, pending] of Object.entries(ledger.pendingPushes ?? {})) {
    if (pending.base !== currentBase(ledger, path)) {
      clearPendingPush(ledger, path);
      continue;
    }
    if (context.ignored(path) || ledger.files[path]?.pendingConflict !== undefined) continue;
    const entry = remote.get(path);
    if (entry === undefined || !pending.hashes.includes(entry.hash)) continue;
    // 增量拼出来的树没有 rev（空串）。
    confirmPendingPush(ledger, path, { hash: entry.hash, rev: entry.rev === "" ? null : entry.rev }, context);
    confirmed.push(path);
  }
  return confirmed;
}
