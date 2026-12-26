/**
 * 账本里挂着的冲突，这一轮还算不算数。
 *
 * 判断只看三样：本机现在是哪一版、远端现在是哪一版、记下冲突时各是哪一版。
 * 全树轮和增量轮用同一套判断，差别只在「远端现在是哪一版」从哪来：
 *
 * - 全树轮：树里写着；
 * - 增量轮：在变更集里的用变更集给的；不在的就是没变过，仍是冲突里记下的那一版。
 *   **不能**用账本基线（`remoteHash`）：它是冲突之前的共同祖先，比远端旧。
 */

import type { SyncLedgerFile } from "./state";

export interface ConflictSides {
  local: string | null;
  remote: string | null;
  /** 列了整棵树：过期之后，这一轮的 diff 会把它完整地重判一遍。 */
  fullTree: boolean;
}

export type ConflictVerdict =
  /** 两边已经是同一份：对齐基线，去掉冲突。 */
  | "identical"
  /** 只剩一边有改动，或两边都没有了：去掉标记，按普通改动处理。 */
  | "expired"
  /** 仍是冲突。 */
  | "pending";

export function recheckConflict(file: SyncLedgerFile, sides: ConflictSides): ConflictVerdict {
  const pending = file.pendingConflict;
  if (pending === undefined) return "expired";
  const { local, remote } = sides;
  if (local !== null && local === remote) return "identical";
  if (local === pending.localId && remote === pending.remoteId) return "pending";
  // 有一边变过。
  if (sides.fullTree || (local === null && remote === null)) return "expired";
  /*
   * 增量轮没有完整的远端，过期之后不一定会被重判：只有「其中一边回到了共同祖先」才放行。
   * 其余的（两边仍各改各的）留着，不让它先被推一次、撞一次 409 再变回冲突。
   */
  if (local !== null && remote !== null && (local === file.localHash || (remote !== pending.remoteId && remote === file.remoteHash))) return "expired";
  return "pending";
}
