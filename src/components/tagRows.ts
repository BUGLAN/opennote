import type { TagTreeNode } from "../data/library";
import type { Id, Note } from "../data/types";
import type { TreePlace } from "./fileTreeRows";

/*
 * 侧栏标签树拍平成的行数组：和文件树（`fileTreeRows.ts`）同一个形状，好共用一套键盘规则。
 *
 * 同一篇笔记会在它的每个标签下各出现一次，所以笔记行的 key 带着标签路径。
 */

export type TagRow =
  | (TreePlace & { kind: "tag"; key: string; node: TagTreeNode; depth: number; open: boolean; hasChildren: boolean })
  | (TreePlace & { kind: "note"; key: string; note: Note; depth: number });

export interface TagRowsInput {
  roots: readonly TagTreeNode[];
  /** 搜索词，已经切开、转成小写；空 = 整棵树。 */
  terms: readonly string[];
  expanded: readonly string[];
  collapsed: readonly string[];
}

export function tagRowKey(path: string): string {
  return `tag:${path}`;
}

/** 用换行分开两段：标签和路径里都可能有冒号、斜杠。 */
export function tagNoteRowKey(path: string, id: Id): string {
  return `note:${path}\n${id}`;
}

/** 过滤后的可见子树：只保留「标签路径命中」或「子树里有命中」的节点。 */
interface VisibleTagNode {
  node: TagTreeNode;
  /** 这个节点下要画的笔记：标签自身命中时是全部（文件夹名命中的同款语义），否则只剩标题命中的。 */
  notes: Note[];
  children: VisibleTagNode[];
}

/** 多关键词 AND（与 `treeFilterFor()` 同一口径）：标签按完整路径、笔记按标题参与匹配。 */
function filterTagTree(nodes: readonly TagTreeNode[], terms: readonly string[]): VisibleTagNode[] {
  const result: VisibleTagNode[] = [];
  for (const node of nodes) {
    const children = filterTagTree(node.children, terms);
    const pathHit = terms.length > 0 && terms.every((term) => node.path.toLowerCase().includes(term));
    const notes = pathHit
      ? node.notes
      : node.notes.filter((note) => terms.every((term) => note.title.toLowerCase().includes(term)));
    if (!pathHit && !notes.length && !children.length) continue;
    result.push({ node, notes, children });
  }
  return result;
}

/** 深度优先：先子标签、后笔记。 */
export function flattenTags({ roots, terms, expanded, collapsed }: TagRowsInput): TagRow[] {
  const rows: TagRow[] = [];
  // 与文件夹同一条规则：平时只有展开过的才开着；过滤时默认全展开，只有手动收起过的才收着。
  const filtered = terms.length > 0;
  const listed = new Set(filtered ? collapsed : expanded);

  const walk = (entries: readonly VisibleTagNode[], notes: readonly Note[], parent: string, depth: number): void => {
    const size = entries.length + notes.length;
    entries.forEach(({ node, notes: own, children }, index) => {
      const open = filtered ? !listed.has(node.path) : listed.has(node.path);
      const hasChildren = children.length > 0 || own.length > 0;
      rows.push({ kind: "tag", key: tagRowKey(node.path), node, depth, open, hasChildren, pos: index + 1, size });
      if (open) walk(children, own, node.path, depth + 1);
    });
    notes.forEach((note, index) => {
      rows.push({ kind: "note", key: tagNoteRowKey(parent, note.id), note, depth, pos: entries.length + index + 1, size });
    });
  };

  walk(filterTagTree(roots, terms), [], "", 0);
  return rows;
}
