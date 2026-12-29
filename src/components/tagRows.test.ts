import { describe, expect, it } from "vitest";
import type { TagTreeNode } from "../data/library";
import type { Note } from "../data/types";
import { flattenTags, tagNoteRowKey, tagRowKey, type TagRow } from "./tagRows";
import { neighborKey, tabStopIndex, treeKeyAction } from "./treeKeys";

const note = (id: string): Note => ({ id, title: id }) as Note;
const tag = (path: string, children: TagTreeNode[], notes: Note[]): TagTreeNode => ({
  path,
  name: path.slice(path.lastIndexOf("/") + 1),
  children,
  notes,
  total: notes.length + children.reduce((sum, child) => sum + child.total, 0),
});

const both = note("两处都有");
const roots = [
  tag("os", [tag("os/linux", [], [both, note("内核")]), tag("os/windows", [], [note("注册表")])], [note("总览")]),
  tag("常用", [], [both]),
];

const flat = (options: Partial<Parameters<typeof flattenTags>[0]> = {}): TagRow[] =>
  flattenTags({ roots, terms: [], expanded: ["os", "os/linux", "常用"], collapsed: [], ...options });

const brief = (rows: TagRow[]) =>
  rows.map((row) => [row.kind === "tag" ? `#${row.node.path}` : row.note.id, row.depth, row.pos, row.size]);

describe("flattenTags", () => {
  it("先子标签、后笔记；层级和同级序号连着数", () => {
    expect(brief(flat())).toEqual([
      ["#os", 0, 1, 2],
      ["#os/linux", 1, 1, 3],
      ["两处都有", 2, 1, 2],
      ["内核", 2, 2, 2],
      ["#os/windows", 1, 2, 3],
      ["总览", 1, 3, 3],
      ["#常用", 0, 2, 2],
      ["两处都有", 1, 1, 1],
    ]);
  });

  it("同一篇笔记在两个标签下各一行，key 不重", () => {
    const keys = flat().map((row) => row.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toContain(tagNoteRowKey("os/linux", "两处都有"));
    expect(keys).toContain(tagNoteRowKey("常用", "两处都有"));
  });

  it("过滤时默认全展开，手动收起过的才收着；只留命中的", () => {
    expect(brief(flat({ terms: ["linux"], expanded: [] }))).toEqual([
      ["#os", 0, 1, 1],
      ["#os/linux", 1, 1, 1],
      ["两处都有", 2, 1, 2],
      ["内核", 2, 2, 2],
    ]);
    expect(brief(flat({ terms: ["linux"], collapsed: ["os"] }))).toEqual([["#os", 0, 1, 1]]);
    expect(flat({ terms: ["没有"] })).toEqual([]);
  });
});

describe("标签树用文件树的键盘规则", () => {
  const rows = flat();

  it("右：收着的展开，展开的进第一个子项；左：展开的收起，否则回父标签", () => {
    expect(treeKeyAction(rows, 4, "ArrowRight")).toEqual({ kind: "expand", id: "os/windows" });
    expect(treeKeyAction(rows, 0, "ArrowRight")).toEqual({ kind: "focus", index: 1 });
    expect(treeKeyAction(rows, 1, "ArrowLeft")).toEqual({ kind: "collapse", id: "os/linux" });
    expect(treeKeyAction(rows, 3, "ArrowLeft")).toEqual({ kind: "focus", index: 1 });
    expect(treeKeyAction(rows, 5, "ArrowLeft")).toEqual({ kind: "focus", index: 0 });
    expect(treeKeyAction(rows, 7, "ArrowLeft")).toEqual({ kind: "focus", index: 6 });
  });

  it("停留点、行没了之后的邻居，按带标签路径的 key 认", () => {
    expect(tabStopIndex(rows, tagNoteRowKey("常用", "两处都有"), null)).toBe(7);
    expect(tabStopIndex(rows, null, tagNoteRowKey("os/linux", "两处都有"))).toBe(2);
    expect(neighborKey(rows, 6)).toBe(tagRowKey("常用"));
  });
});
