import { childFolders, folderStats, notesInFolder, type LibraryState } from "../data/library";
import type { Folder, Id, Note, SortKey } from "../data/types";

/*
 * 侧栏文件树拍平成的行数组。
 *
 * 树只渲染可视区（`virtualRows.ts`），所以「有哪些行、谁在谁下面」要先算成一个数组，
 * 不能再靠组件一层层递归。平时和搜索时走的是同一份：搜索只是多一个可见集合。
 */

/** 搜索时可见的东西（由 `treeFilterFor()` 算）；`null` = 整棵树。 */
export interface TreeFilter {
  notes: Set<Id>;
  folders: Set<Id>;
}

/** 在同级里的第几个（从 1 数）、同级共几个：只渲染可视区，读屏数不出来，要写在行上。 */
export interface TreePlace {
  pos: number;
  size: number;
}

/**
 * 一行。笔记行只带 id，标题、星标这些到渲染时再从笔记库取：
 * 打字改的是笔记内容，行的位置没变，数组就能原样复用。
 */
export type TreeRow =
  | (TreePlace & {
      kind: "folder";
      key: string;
      folder: Folder;
      depth: number;
      open: boolean;
      hasChildren: boolean;
      /** 收起时行尾那个数（含子目录里的笔记）；展开时是 0，不显示。 */
      count: number;
    })
  | (TreePlace & { kind: "note"; key: string; id: Id; depth: number })
  | { kind: "group"; key: string; label: string };

export interface TreeRowsInput {
  library: LibraryState;
  sort: SortKey;
  expanded: readonly Id[];
  collapsed: readonly Id[];
  filter: TreeFilter | null;
}

export function folderRowKey(id: Id): string {
  return `folder:${id}`;
}

export function noteRowKey(id: Id): string {
  return `note:${id}`;
}

/** 深度优先：先子文件夹、后笔记；没归档的笔记排在最后，前面标一行「未归档」。 */
export function flattenTree({ library, sort, expanded, collapsed, filter }: TreeRowsInput): TreeRow[] {
  const rows: TreeRow[] = [];
  /*
   * 过滤时默认展开（命中路径要一眼看得见），只有手动收起过的才收着；
   * 平时反过来，只有展开过的才开着。
   */
  const listed = new Set(filter ? collapsed : expanded);
  const isOpen = (id: Id): boolean => (filter ? !listed.has(id) : listed.has(id));
  const foldersIn = (parentId: Id | null): Folder[] => {
    const folders = childFolders(library, parentId);
    return filter ? folders.filter((folder) => filter.folders.has(folder.id)) : folders;
  };
  const notesIn = (folderId: Id | null): Note[] => {
    const notes = notesInFolder(library, folderId, { sort });
    return filter ? notes.filter((note) => filter.notes.has(note.id)) : notes;
  };
  /** 笔记排在同级的文件夹后面，序号接着往下数。 */
  const pushNotes = (notes: Note[], depth: number, foldersAbove: number): void => {
    const size = foldersAbove + notes.length;
    notes.forEach((note, index) => {
      rows.push({ kind: "note", key: noteRowKey(note.id), id: note.id, depth, pos: foldersAbove + index + 1, size });
    });
  };

  const walk = (folder: Folder, depth: number, pos: number, size: number): void => {
    const open = isOpen(folder.id);
    const stats = folderStats(library, folder.id);
    if (!open) {
      // 收着的文件夹不排序它的笔记，只问里面有没有东西。
      const hasChildren = filter
        ? foldersIn(folder.id).length > 0 || notesIn(folder.id).length > 0
        : stats.folders > 0 || stats.notes > 0;
      rows.push({ kind: "folder", key: folderRowKey(folder.id), folder, depth, open, hasChildren, count: stats.notes, pos, size });
      return;
    }
    const children = foldersIn(folder.id);
    const notes = notesIn(folder.id);
    rows.push({
      kind: "folder",
      key: folderRowKey(folder.id),
      folder,
      depth,
      open,
      hasChildren: children.length > 0 || notes.length > 0,
      count: 0,
      pos,
      size,
    });
    children.forEach((child, index) => walk(child, depth + 1, index + 1, children.length + notes.length));
    pushNotes(notes, depth + 1, children.length);
  };

  const roots = foldersIn(null);
  const loose = notesIn(null);
  roots.forEach((folder, index) => walk(folder, 0, index + 1, roots.length + loose.length));
  if (loose.length) {
    if (roots.length) rows.push({ kind: "group", key: "group:loose", label: "未归档" });
    pushNotes(loose, 0, roots.length);
  }
  return rows;
}

/** 这篇笔记已经排在它那个文件夹的第一位，或者根本没显示出来。 */
function isFirstOrHidden(rows: readonly TreeRow[], id: Id): boolean {
  const key = noteRowKey(id);
  const index = rows.findIndex((row) => row.key === key);
  if (index <= 0) return true;
  const row = rows[index];
  const above = rows[index - 1];
  // 紧挨着的两行笔记缩进相同 = 同一个文件夹里的前后两篇。
  return !(row.kind === "note" && above.kind === "note" && above.depth === row.depth);
}

/** 笔记库换了一版，但每篇笔记在树里的位置都没变（典型：在编辑器里打字）。 */
function keepsPlaces(rows: readonly TreeRow[], before: Record<Id, Note>, after: Record<Id, Note>, sort: SortKey): boolean {
  if (before === after) return true;
  let size = 0;
  for (const id in after) {
    size += 1;
    const was = before[id];
    const now = after[id];
    if (was === now) continue;
    if (!was || was.folderId !== now.folderId) return false;
    if (sort === "title" && was.title !== now.title) return false;
    if (sort === "created" && was.createdAt !== now.createdAt) return false;
    if (sort === "updated" && was.updatedAt !== now.updatedAt) {
      // 按修改时间排：正在写的那篇第一下就升到了最前，之后时间再往后推，位置也不变。
      if (now.updatedAt < was.updatedAt || !isFirstOrHidden(rows, id)) return false;
    }
  }
  // 上面已经确认新的每一篇旧的里都有，所以数量相同 = 没有删掉的。
  for (const _id in before) size -= 1;
  return size === 0;
}

/**
 * 带一格缓存的 `flattenTree`：树的结构没变就返回**同一个数组**。
 * 打字每键都会换一份笔记库，全部展开的大笔记本里每次重排几千行就是卡顿的一部分。
 */
export function createTreeRows(): (input: TreeRowsInput) => TreeRow[] {
  let last: { input: TreeRowsInput; rows: TreeRow[] } | null = null;
  return (input) => {
    const reusable =
      last !== null &&
      last.input.library.folders === input.library.folders &&
      last.input.sort === input.sort &&
      last.input.expanded === input.expanded &&
      last.input.collapsed === input.collapsed &&
      last.input.filter === input.filter &&
      keepsPlaces(last.rows, last.input.library.notes, input.library.notes, input.sort);
    last = { input, rows: reusable && last ? last.rows : flattenTree(input) };
    return last.rows;
  };
}
