import type { TreeItem } from "../data/treeBatch";
import type { Id } from "../data/types";
import { folderRowKey, noteRowKey, type TreeRow } from "./fileTreeRows";

/*
 * 文件树的多选：选中了哪些行、连选从哪一行算起。只看行数组，不碰 DOM。
 *
 * 选中的都是**看得见**的行：文件夹一收起，里面的就不再算选中，批量操作不会动到看不见的东西。
 */

export interface TreeSelection {
  /** 选中的行（`TreeRow.key`）。 */
  keys: ReadonlySet<string>;
  /** 连选的起点：最后一次单独点到的那行。 */
  anchor: string | null;
}

export const NO_SELECTION: TreeSelection = { keys: new Set(), anchor: null };

/** 没有选中任何东西，只记住下一次连选从哪一行算起。 */
export function anchorAt(key: string | null): TreeSelection {
  return { keys: NO_SELECTION.keys, anchor: key };
}

export function toggleRow({ keys }: TreeSelection, key: string): TreeSelection {
  const next = new Set(keys);
  if (!next.delete(key)) next.add(key);
  return { keys: next, anchor: key };
}

/** 选中 `anchor` 到 `to` 之间的所有行（含两头）；没有起点就只选 `to`。起点不变，接着连选还从它算。 */
export function selectRange(rows: readonly TreeRow[], anchor: string | null, to: string): TreeSelection {
  const end = rows.findIndex((row) => row.key === to);
  const start = rows.findIndex((row) => row.key === anchor);
  const from = start < 0 ? end : start;
  const range = rows.slice(Math.min(from, end), Math.max(from, end) + 1);
  return {
    keys: new Set(range.filter((row) => row.kind !== "group").map((row) => row.key)),
    anchor: rows[from]?.key ?? null,
  };
}

/** 行数组换了：不在树里的行不再算选中。没变就返回原来那一份。 */
export function pruneSelection(selection: TreeSelection, rows: readonly TreeRow[]): TreeSelection {
  const { keys, anchor } = selection;
  if (!keys.size && anchor === null) return selection;
  const present = new Set(rows.map((row) => row.key));
  const kept = [...keys].filter((key) => present.has(key));
  const nextAnchor = anchor !== null && present.has(anchor) ? anchor : null;
  if (kept.length === keys.size && nextAnchor === anchor) return selection;
  return { keys: new Set(kept), anchor: nextAnchor };
}

/** 路径改了（改名、移动）：选中的还是同一批。 */
export function remapSelection({ keys, anchor }: TreeSelection, replace: (id: Id) => Id): TreeSelection {
  const remap = (key: string): string => {
    const at = key.indexOf(":") + 1;
    return key.slice(0, at) + replace(key.slice(at));
  };
  return { keys: new Set([...keys].map(remap)), anchor: anchor === null ? null : remap(anchor) };
}

export function itemKey(item: TreeItem): string {
  return item.kind === "folder" ? folderRowKey(item.id) : noteRowKey(item.id);
}

/** 选中的东西，按树里从上到下的顺序。 */
export function selectedItems(selection: TreeSelection, rows: readonly TreeRow[]): TreeItem[] {
  const items: TreeItem[] = [];
  for (const row of rows) {
    if (row.kind === "group" || !selection.keys.has(row.key)) continue;
    items.push(row.kind === "folder" ? { kind: "folder", id: row.folder.id } : { kind: "note", id: row.id });
  }
  return items;
}
