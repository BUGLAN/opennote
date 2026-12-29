/**
 * 「正要写进本机、但账本还没记下」的拉取。推送那一侧的对应物是 `pendingPush.ts`。
 *
 * ## 为什么要记
 *
 * 新内容写进了磁盘，账本还没落盘应用就退出：盘上的基线停在更早一版。远端这时又改了同一篇，
 * 三方比对就成了「本机、远端都改过」—— 而「本机版本」就是上次拉下来的那份，没人动过它。
 *
 * 所以写盘**之前**先把「要写的是哪一版」写进账本并落盘。下一轮比对之前，本机恰好是这一版
 * ⇒ 那次其实写成了，以它为基线；不是 ⇒ 没写成（或者用户又改过），基线不动，照常比对。
 *
 * ## 为什么连 `base` 一起记
 *
 * 与推送同一个理由：基线一旦前移，本机再出现同样的内容就是**用户**改回去的，
 * 认成拉取的会静默盖掉它。对不上即作废。
 *
 * ## 记的是哪一种标识
 *
 * 本机扫描出来的和远端报的是同一种：明文都是 sha256，端到端加密都是 `ehash`（对明文算的 HMAC，
 * 推送时由客户端算好交上去，见 `workspaceFiles.ts` 的 `hashOf`）。所以记远端报的那个，不用先解密再算一遍。
 */

import type { LocalScan } from "./localScan";
import { setBaseline, type RemoteEntry, type SyncLedger } from "./state";

/** 一条路径上还没记账的拉取。 */
export interface PendingPull {
  /** 写盘时的基线（账本里的 `remoteHash`；本机原来没有这一条时为 `null`）。 */
  base: string | null;
  /** 要写下去的那一版。 */
  hash: string;
  /** 它在磁盘上会叫什么；只在与路径的大小写不同时有（见 `caseRename.ts` 的 `diskPaths`）。 */
  diskPath?: string;
}

function currentBase(ledger: SyncLedger, path: string): string | null {
  return ledger.files[path]?.remoteHash ?? null;
}

/** 写盘之前调：记下这一版。返回账本有没有变；变了的话，调用方要先落盘再写。 */
export function notePendingPull(ledger: SyncLedger, path: string, hash: string, diskPath: string = path): boolean {
  const base = currentBase(ledger, path);
  const all = (ledger.pendingPulls ??= {});
  const existing = all[path];
  if (existing !== undefined && existing.base === base && existing.hash === hash) return false;
  all[path] = { base, hash, ...(diskPath === path ? {} : { diskPath }) };
  return true;
}

/** 这条路径有定论了（写成 / 没写成 / 判成冲突 / 远端没有了）。 */
export function clearPendingPull(ledger: SyncLedger, path: string): void {
  if (ledger.pendingPulls === undefined) return;
  delete ledger.pendingPulls[path];
  if (Object.keys(ledger.pendingPulls).length === 0) delete ledger.pendingPulls;
}

/**
 * 每轮比对之前，用这一轮的本机扫描把上次留下的记录全部结掉，返回认出来的那些。
 *
 * 必须在 `settlePendingPushes` 之前：基线前移之后，依着旧基线的推送记录才会作废。
 * 只有说不准本机是哪一版的（读不出来、没扫全、被忽略）才留到下一轮。
 */
export function settlePendingPulls(
  ledger: SyncLedger,
  remote: ReadonlyMap<string, RemoteEntry>,
  context: { scan: LocalScan; now: number; ignored: (path: string) => boolean },
): string[] {
  if (ledger.pendingPulls === undefined) return [];
  const { scan } = context;
  const local = new Map(scan.files.map((file) => [file.path, file.hash]));
  const unreadable = new Set(scan.failed.map((file) => file.path));
  const settled: string[] = [];
  for (const [path, pending] of Object.entries(ledger.pendingPulls)) {
    if (context.ignored(path)) continue;
    const name = local.has(path) || unreadable.has(path) ? path : (pending.diskPath ?? ledger.diskPaths?.[path] ?? path);
    const hash = local.get(name);
    const valid = pending.base === currentBase(ledger, path) && ledger.files[path]?.pendingConflict === undefined;
    if (valid && hash === undefined && (unreadable.has(name) || scan.unreadable.length > 0)) continue;
    clearPendingPull(ledger, path);
    if (!valid || hash !== pending.hash) continue;
    // 远端视图不动：它是这一轮刚取的，可能已经比写下去的这一版新。
    const entry = remote.get(path);
    setBaseline(ledger, path, { localHash: hash, remote: { hash, rev: entry?.hash === hash ? entry.rev : null } }, context.now);
    if (name !== path) (ledger.diskPaths ??= {})[path] = name;
    settled.push(path);
  }
  return settled;
}
