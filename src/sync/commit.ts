/**
 * 一轮的第四步：把结果记进账本、把游标往前推。账本和游标**只在这个文件里**提交。
 *
 * ## 分两层，因为中途也会落盘
 *
 * - **每一条做完**：`recordOutcome` 在同一步里（中间没有 `await`）改基线、远端视图和冲突标记。
 *   账本每 2 秒、以及每次推送之前会写一次盘，写下去的是整份 JSON；这样不管写在哪一刻，
 *   盘上的基线和视图都是对得上的：做完的那些已经配好对，没做完的那些视图比基线新，下一轮接着做。
 * - **整轮做完**：`commitRound` 推进检查点。远端那份和本机那份一起动，并给账本换上配对的版本号
 *   （见 `cursor.ts`）；随后调用方把账本写盘。
 *
 * 整轮中途抛错 ⇒ 不会走到 `commitRound`，游标停在原地。已经记下的那些不用回滚：
 * 从旧游标重问一遍变更，盖到更新的视图上，结果不变。
 */

import { advanceCursor, type CursorStore } from "./cursor";
import type { ItemFailure } from "./itemFailures";
import { clearPendingPull } from "./pendingPull";
import { clearPendingPush } from "./pendingPush";
import type { SyncProvider } from "./provider-types";
import type { EngineConflict, RejectedPush, SyncLogEvent, SyncOnceResult } from "./roundTypes";
import { alignBaseline, bidForPath, dropBaseline, noteRemote, type SyncLedger } from "./state";

/** 远端某一版（只要标识和修订号）。 */
type RemoteVersion = { hash: string; rev: string | null };

/** 执行一条动作的结果。 */
export type ItemOutcome =
  /** 推上去了。 */
  | { type: "pushed"; path: string; localHash: string; remote: RemoteVersion }
  /** 拉下来了。`diskPath` = 磁盘上实际的写法（写进了大小写不同的已有目录）。 */
  | { type: "pulled"; path: string; localHash: string; remote: RemoteVersion; diskPath?: string }
  /** 没有传任何东西，但两边其实已经一致（内容相同，或只差格式）。 */
  | { type: "settled"; path: string; localHash: string; remote: RemoteVersion }
  /** 一边已经没有了，另一边跟着删掉。`gone` = 远端早就没有了，没有真的删；`trashPath` = 本机那篇移进了回收站的哪里。 */
  | { type: "removed"; side: "local" | "remote"; path: string; gone?: boolean; trashPath?: string }
  /**
   * 列为冲突，两边都不动。
   *
   * `during`：`compare` = 比过正文，确实不同；`push` = 写远端时被拒；`pull` = 写本机时发现又变了。
   * `current` = 远端刚告诉我们的那一版（`null` = 没有了）；没问过就不带。
   */
  | { type: "conflict"; during: "compare" | "push" | "pull"; conflict: EngineConflict; current?: RemoteVersion | null; formatChecked?: boolean }
  /** 服务端拒收（413）。 */
  | { type: "rejected"; rejected: RejectedPush }
  | { type: "failed"; failure: ItemFailure }
  /** 列树时还在、读的时候没了：留给下一轮按「远端删除」处理，这里**不猜**（§6.1）。 */
  | { type: "vanished"; path: string };

/**
 * 把一条冲突**记进账本**（N1：不能让它从列表里消失、更不能被推出去）。
 *
 * 账本里还没有这一条时（「两边各自新建了同一路径」，或推送时撞了 409 的新文件）要先补一条
 * **占位**：`remoteHash: null` + `localHash: null`。这样选是有意的 ——
 * - 下一轮 `planPull` 仍然判「远端变了」、也仍然判「本地变了」，
 *   于是它会被**重新判成冲突**，而不是被当成「远端没动」放行推送；
 * - **绝不能**把 `remoteHash` 记成远端当前值：那等于把 CAS 依据前移，下一轮用户一改本地，
 *   推送就会静默盖掉对方那一版（H1，红线 5）。
 * 用户裁决（`resolution.ts`）时这一条会被整体重写。
 */
export function markConflict(
  ledger: SyncLedger,
  conflict: EngineConflict,
  now: number,
  options: { formatChecked?: boolean } = {},
): void {
  const { path, kind, localId, remoteId } = conflict;
  const entry = (ledger.files[path] ??= {
    bid: bidForPath(ledger, path),
    localHash: null,
    remoteHash: null,
    rev: null,
    imported: true,
    syncedAt: now,
  });
  entry.pendingConflict = { kind, localId, remoteId, at: now, ...(options.formatChecked === true ? { formatChecked: true } : {}) };
}

/** 把一条结果记进账本。同步完成，调用方不得在「动作成功」和它之间再等别的。 */
export function recordOutcome(ledger: SyncLedger, outcome: ItemOutcome, now: number): void {
  switch (outcome.type) {
    case "pushed":
    case "settled":
      alignBaseline(ledger, outcome.path, outcome, now);
      clearPendingPush(ledger, outcome.path);
      return;
    case "pulled":
      alignBaseline(ledger, outcome.path, outcome, now);
      clearPendingPull(ledger, outcome.path);
      if (outcome.diskPath !== undefined) (ledger.diskPaths ??= {})[outcome.path] = outcome.diskPath;
      return;
    case "removed":
      /*
       * **账本整条去掉**，不留「我们管过它」的痕迹：`imported: true` + 本地没有 ⇒ `planPush` 每一轮都会
       * 再发一次 DELETE；别的设备后来在同一路径新建笔记时，还会误判成冲突。
       * 「删除」的痕迹由远端墓碑承担（§6.4 规则 3）。
       */
      dropBaseline(ledger, outcome.path);
      if (outcome.side === "remote") clearPendingPush(ledger, outcome.path);
      return;
    case "conflict":
      // 基线（CAS 依据）**一个字都不改**，远端现在那一版只进视图和冲突标记。
      markConflict(ledger, outcome.conflict, now, { formatChecked: outcome.formatChecked === true });
      if (outcome.current !== undefined) noteRemote(ledger, outcome.conflict.path, outcome.current);
      clearPendingPull(ledger, outcome.conflict.path);
      // 远端有了明确的答复，不再是「没确认」。
      if (outcome.during === "push") clearPendingPush(ledger, outcome.conflict.path);
      return;
    case "failed":
      clearPendingPull(ledger, outcome.failure.path);
      return;
    case "vanished":
      clearPendingPull(ledger, outcome.path);
      return;
    case "rejected":
      return;
  }
}

/** 把计划里整理好的账本换上去。原地换：会话、裁决、界面拿着的都是同一个对象。 */
export function adoptLedger(ledger: SyncLedger, next: SyncLedger): void {
  for (const key of Object.keys(ledger)) if (!(key in next)) delete (ledger as unknown as Record<string, unknown>)[key];
  Object.assign(ledger, next);
}

export interface CommitTarget {
  provider: SyncProvider;
  ledger: SyncLedger;
  /** 本机的游标存在哪；没给 = 调用方自己记（测试）。 */
  cursor?: { store: CursorStore; key: string };
  log?: ((kind: SyncLogEvent["kind"], detail: SyncLogEvent["detail"]) => void) | undefined;
}

/**
 * 整轮做完：提交检查点。`result.checkpoint` 是这一轮**开始时**的游标（`null` = 有没做完的，不前进）。
 *
 * 不能在推拉做完之后重新取「此刻」的游标：这一轮进行中别的设备推的改动，序号落在
 * 「开始」和「此刻」之间，而本轮的视图里没有它们 —— 拿「此刻」当下一轮的 `since`，
 * 它们就永远收不到了，界面还显示「已同步」。
 * 代价是自己推上去的那几条下一轮会再看见一次；它们与视图里的相同，不会引起任何动作。
 */
export async function commitRound(result: SyncOnceResult, target: CommitTarget): Promise<SyncOnceResult> {
  const { checkpoint } = result;
  if (checkpoint === null) return result;
  try {
    await target.provider.checkpoint(checkpoint);
  } catch (error) {
    // 不在这里抛：文件已经落盘、账本也改了，得先让调用方刷新界面、写下账本，再把这个错误报出来。
    target.log?.("checkpoint", { failed: true });
    return { ...result, checkpoint: null, checkpointError: error };
  }
  target.log?.("checkpoint", { cursor: checkpoint });
  if (target.cursor !== undefined) advanceCursor(target.cursor.store, target.cursor.key, target.ledger, checkpoint);
  return result;
}
