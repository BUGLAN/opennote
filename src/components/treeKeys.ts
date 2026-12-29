import type { Id } from "../data/types";
import type { TreeRow } from "./fileTreeRows";
import type { TagRow } from "./tagRows";

/*
 * 侧栏两棵树（文件、标签）的键盘规则（WAI-ARIA 的 tree 模式），只看行数组，不碰 DOM。
 */

export type TreeKeyRow = TreeRow | TagRow;

/** `id`：文件夹的 id，或标签的完整路径。 */
export type TreeKeyAction =
  | { kind: "focus"; index: number }
  | { kind: "expand"; id: Id }
  | { kind: "collapse"; id: Id };

const TREE_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"]);

/** 归树管的键：走不动时（比如在最后一行按下）也要拦住，否则侧栏自己会滚。 */
export function isTreeKey(key: string): boolean {
  return TREE_KEYS.has(key);
}

/** 从 `from` 起往一个方向找第一个能停的行（「未归档」那行不能停）；没有就是 `null`。 */
function rowFrom(rows: readonly TreeKeyRow[], from: number, step: 1 | -1): TreeKeyAction | null {
  for (let index = from; index >= 0 && index < rows.length; index += step) {
    if (rows[index].kind !== "group") return { kind: "focus", index };
  }
  return null;
}

function parentOf(rows: readonly TreeKeyRow[], index: number, depth: number): TreeKeyAction | null {
  if (depth === 0) return null;
  for (let above = index - 1; above >= 0; above -= 1) {
    const row = rows[above];
    if ((row.kind === "folder" || row.kind === "tag") && row.depth < depth) return { kind: "focus", index: above };
  }
  return null;
}

function branchId(row: Extract<TreeKeyRow, { kind: "folder" | "tag" }>): Id {
  return row.kind === "folder" ? row.folder.id : row.node.path;
}

/** 焦点在第 `index` 行时按下 `key` 要做什么；`null` = 什么也不做。 */
export function treeKeyAction(rows: readonly TreeKeyRow[], index: number, key: string): TreeKeyAction | null {
  const row = rows[index];
  if (!row || row.kind === "group") return null;
  if (key === "ArrowDown") return rowFrom(rows, index + 1, 1);
  if (key === "ArrowUp") return rowFrom(rows, index - 1, -1);
  if (key === "Home") return rowFrom(rows, 0, 1);
  if (key === "End") return rowFrom(rows, rows.length - 1, -1);
  // 空文件夹和笔记一样是叶子：没有东西可展开。
  const branch = row.kind !== "note" && row.hasChildren ? row : null;
  if (key === "ArrowRight" && branch) {
    return branch.open ? { kind: "focus", index: index + 1 } : { kind: "expand", id: branchId(branch) };
  }
  if (key === "ArrowLeft") {
    return branch?.open ? { kind: "collapse", id: branchId(branch) } : parentOf(rows, index, row.depth);
  }
  return null;
}

/**
 * 整棵树唯一的 Tab 停留点：有焦点的那行，其次是当前笔记，再其次是第一行。
 * 没有行可停时是 -1。
 */
export function tabStopIndex(rows: readonly TreeKeyRow[], focusedKey: string | null, currentKey: string | null): number {
  let current = -1;
  for (let index = 0; index < rows.length; index += 1) {
    if (rows[index].key === focusedKey) return index;
    if (rows[index].key === currentKey) current = index;
  }
  if (current >= 0) return current;
  return rows.findIndex((row) => row.kind !== "group");
}

/** 有焦点的行没了：焦点交给顶上它位置的那行，后面没有就往前找。 */
export function neighborKey(rows: readonly TreeKeyRow[], index: number): string | null {
  const from = Math.min(Math.max(index, 0), rows.length - 1);
  const next = rowFrom(rows, from, 1) ?? rowFrom(rows, from, -1);
  return next?.kind === "focus" ? rows[next.index].key : null;
}
