/**
 * 账本里挂着的冲突，这一轮还算不算数。
 *
 * 判断只看三样：本机现在是哪一版、远端现在是哪一版（来自远端视图，每一轮都有）、记下冲突时各是哪一版。
 * **不能**拿账本基线（`remoteHash`）当远端现在的版本：它是冲突之前的共同祖先，比远端旧。
 */

import type { SyncLedgerFile } from "./state";

export interface ConflictSides {
  local: string | null;
  remote: string | null;
}

export type ConflictVerdict =
  /** 两边已经是同一份：对齐基线，去掉冲突。 */
  | "identical"
  /** 有一边又变了：去掉标记，由这一轮的比对重新判（可能仍是冲突，只是换成新的那一对版本）。 */
  | "expired"
  /** 仍是冲突。 */
  | "pending";

export function recheckConflict(file: SyncLedgerFile, sides: ConflictSides): ConflictVerdict {
  const pending = file.pendingConflict;
  if (pending === undefined) return "expired";
  const { local, remote } = sides;
  if (local !== null && local === remote) return "identical";
  return local === pending.localId && remote === pending.remoteId ? "pending" : "expired";
}
