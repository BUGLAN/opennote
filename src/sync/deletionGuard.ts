/**
 * 删除保护：拦下来的删除**记进账本**，等用户点「确认删除」或「恢复这些文件」。
 *
 * ## 为什么要记
 *
 * 以前拦下就完了。推送侧每轮都重新拦一次，界面却什么都不说；拉取侧更糟 ——
 * 增量游标已经越过那批墓碑，下一轮「远端没变」，这台设备就永远多出那些文件，再也不提。
 * 记下来之后：没确认之前每一轮都接着拦，确认或恢复之后由**下一轮同步**照着执行
 * （所以离线、关窗都不丢决定，冲突判定也还是引擎那一套）。
 *
 * ## 改名不算删除
 *
 * 改名在同步里是「删旧路径 + 建新路径」。删除项的内容若能在一个**比它新**的路径上找到
 * （这一轮刚新增的，或账本里编号更大的），就是搬走了，不计入阈值、也不拦。
 * 「编号更大」这一半是给分两轮到的改名用的：对方先上传新路径、再删旧路径，中间来一次信号，
 * 这边就会先拉到新增、下一轮才看到删除。一份新路径只抵一条删除，
 * 所以删掉一堆内容相同的文件（空白笔记）照样会被拦。
 */

import { assertDeletionBudget, type LocalFile } from "./diff";
import type { DeletionDecision, DeletionSide, PendingDeletion, SyncLedger } from "./state";

/** 账本里挂着的删除（可按方向取）。 */
function pendingOf(ledger: SyncLedger, side?: DeletionSide): PendingDeletion[] {
  const all = ledger.pendingDeletions ?? [];
  return side === undefined ? all : all.filter((item) => item.side === side);
}

/** 还在等用户决定的（已经点过、只等下一轮执行的不算）。界面只数这些。 */
export function undecidedDeletions(ledger: SyncLedger): PendingDeletion[] {
  return pendingOf(ledger).filter((item) => item.decision === undefined);
}

/** 用户点了「确认删除」/「恢复这些文件」：只记下决定，执行交给下一轮同步。 */
export function decideDeletions(ledger: SyncLedger, side: DeletionSide, paths: readonly string[], decision: DeletionDecision): void {
  const chosen = new Set(paths);
  ledger.pendingDeletions = pendingOf(ledger).map((item) => (item.side === side && chosen.has(item.path) ? { ...item, decision } : item));
}

/** 远端已经删掉、本机还留着、等着用户决定的那些路径。 */
export function pendingPullPaths(ledger: SyncLedger): Set<string> {
  return new Set(pendingOf(ledger, "pull").map((item) => item.path));
}

/**
 * 执行「恢复」：把这些路径的基线去掉，让这一轮的比对当成没同步过的。
 * 本机删了的 ⇒ 远端那份重新拉下来；远端删了的 ⇒ 本机这份重新传上去。
 * 只能在远端树列全了、本地也扫全了的一轮里做。返回这些路径。
 */
export function applyRestores(ledger: SyncLedger): string[] {
  const paths = pendingOf(ledger).filter((item) => item.decision === "restore").map((item) => item.path);
  for (const path of paths) delete ledger.files[path];
  return paths;
}

export interface DeletionVerdict {
  /** 这一轮可以执行的。 */
  run: string[];
  /** 拦下、等用户决定的。 */
  held: string[];
  message: string | null;
}

/** 一条**还在**的文件：内容标识 + 是不是比删除项新。 */
interface Survivor {
  hash: string;
  /** 账本编号；这一轮刚新增的是 `Infinity`。 */
  bid: number;
}

/** 去掉「其实是搬走了」的删除项（一份新路径只抵一条）。 */
function withoutMoved(deletes: { path: string; hash: string | null; bid: number }[], survivors: Survivor[]): string[] {
  const byHash = new Map<string, number[]>();
  for (const { hash, bid } of survivors) byHash.set(hash, [...(byHash.get(hash) ?? []), bid]);
  return deletes
    .filter(({ hash, bid }) => {
      const bids = hash === null ? undefined : byHash.get(hash);
      const index = bids?.findIndex((candidate) => candidate > bid) ?? -1;
      if (index < 0) return true;
      bids!.splice(index, 1);
      return false;
    })
    .map((item) => item.path);
}

function bidIn(ledger: SyncLedger, fresh: ReadonlySet<string>, path: string): number {
  return fresh.has(path) ? Infinity : (ledger.files[path]?.bid ?? 0);
}

interface PullDeletes {
  /** 远端删掉的。 */
  paths: readonly string[];
  ledger: SyncLedger;
  local: readonly LocalFile[];
  fresh: ReadonlySet<string>;
}

/** 拉取侧还在的文件。比远端标识；本轮拉下来的已经记进账本，只是不在开头那次扫描里。 */
function pulledSurvivors({ paths, ledger, local, fresh }: PullDeletes): Survivor[] {
  const deleting = new Set(paths);
  const present = new Set(local.map((file) => file.path));
  const survivors: Survivor[] = [];
  for (const [path, file] of Object.entries(ledger.files)) {
    if (file.remoteHash === null || deleting.has(path) || !(present.has(path) || fresh.has(path))) continue;
    survivors.push({ hash: file.remoteHash, bid: bidIn(ledger, fresh, path) });
  }
  return survivors;
}

/**
 * 远端删掉的这些里，哪些其实是改名 / 移动：旧文件直接删，不进回收站。
 *
 * `unknown` = 远端现存、但还认不出路径的那些的内容标识。加密笔记本改名时，新名要等对照表到了
 * 才认得出（同一轮里补一次，见 `session.ts`），旧名却已经看到删除了。
 */
export function movedAway(input: PullDeletes & { unknown: readonly string[] }): Set<string> {
  const { paths, ledger, unknown } = input;
  const survivors = [...pulledSurvivors(input), ...unknown.map((hash): Survivor => ({ hash, bid: Infinity }))];
  const deletes = paths.map((path) => ({ path, hash: ledger.files[path]?.remoteHash ?? null, bid: ledger.files[path]?.bid ?? 0 }));
  const lost = new Set(withoutMoved(deletes, survivors));
  return new Set(paths.filter((path) => !lost.has(path)));
}

/**
 * 一个方向的删除能不能执行。要么都删、要么都不删（搬走的除外）—— 半删状态比不删更难收拾。
 *
 * `fresh` = 这一轮新增的路径；`confirmed` = 用户已经点过「确认删除」的。
 */
export function guardDeletions(input: {
  side: DeletionSide;
  paths: string[];
  ledger: SyncLedger;
  local: readonly LocalFile[];
  fresh: ReadonlySet<string>;
  confirmed: ReadonlySet<string>;
  totalKnown: number;
}): DeletionVerdict {
  const { side, paths, ledger, fresh, confirmed, totalKnown } = input;
  const undecided = new Set(pendingOf(ledger, side).filter((item) => !confirmed.has(item.path)).map((item) => item.path));
  const open = paths.filter((path) => !confirmed.has(path));
  if (assertDeletionBudget(totalKnown, open.length) === null && !open.some((path) => undecided.has(path))) {
    return { run: paths, held: [], message: null };
  }

  const survivors = side === "push"
    ? input.local.map((file): Survivor => ({ hash: file.hash, bid: bidIn(ledger, fresh, file.path) }))
    : pulledSurvivors(input);
  const lost = withoutMoved(
    open.map((path) => {
      const file = ledger.files[path];
      return { path, hash: (side === "push" ? file?.localHash : file?.remoteHash) ?? null, bid: file?.bid ?? 0 };
    }),
    survivors,
  );

  const overBudget = assertDeletionBudget(totalKnown, lost.length);
  // 已经在等确认的，不因为总数降到阈值以下就自己删掉。
  const held = overBudget === null ? lost.filter((path) => undecided.has(path)) : lost;
  const heldSet = new Set(held);
  return {
    run: paths.filter((path) => !heldSet.has(path)),
    held,
    message: overBudget ?? (held.length > 0 ? `还有 ${held.length} 个文件的删除等待确认。` : null),
  };
}

/**
 * 一轮收尾：把「还挂着的」写回账本。
 *
 * 决定从账本**当前**的条目里取：同步进行中用户点了确认 / 恢复，不能被这一轮的收尾盖掉。
 */
export function settlePendingDeletions(
  ledger: SyncLedger,
  outcome: {
    held: Record<DeletionSide, string[]>;
    /** 该删而没删成的（这一条失败了）：当成已确认，下一轮接着删。 */
    unfinished: Record<DeletionSide, string[]>;
    /** 要恢复而没拿回来的：下一轮再试。 */
    restoreAgain: string[];
    /** 这一轮说不准它现在怎样（本地没扫全 / 远端树没取全 / 这个文件读不出来）⇒ 原来挂着的留着。 */
    unknown: (path: string) => boolean;
  },
): void {
  const key = (item: { side: DeletionSide; path: string }): string => `${item.side}:${item.path}`;
  const before = new Map(pendingOf(ledger).map((item) => [key(item), item]));
  const next = new Map<string, PendingDeletion>();
  const again = new Set(outcome.restoreAgain);
  for (const [id, item] of before) {
    const file = ledger.files[item.path];
    if (again.has(item.path) || (outcome.unknown(item.path) && file !== undefined && file.pendingConflict === undefined)) next.set(id, item);
  }
  for (const side of ["push", "pull"] as const) {
    for (const path of outcome.held[side]) {
      const item: PendingDeletion = { side, path };
      next.set(key(item), before.get(key(item)) ?? item);
    }
    for (const path of outcome.unfinished[side]) {
      const file = ledger.files[path];
      if (file === undefined || file.pendingConflict !== undefined) continue;
      const item: PendingDeletion = { side, path, decision: "delete" };
      next.set(key(item), item);
    }
  }
  if (next.size === 0) delete ledger.pendingDeletions;
  // 远端给变更的顺序不固定；排一下，界面上的名单才稳定。
  else ledger.pendingDeletions = [...next.values()].sort((a, b) => a.path.localeCompare(b.path));
}
