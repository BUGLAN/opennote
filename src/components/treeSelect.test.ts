import { describe, expect, it } from "vitest";
import type { Folder } from "../data/types";
import { folderRowKey, noteRowKey, type TreeRow } from "./fileTreeRows";
import { anchorAt, NO_SELECTION, pruneSelection, remapSelection, selectedItems, selectRange, toggleRow } from "./treeSelect";

const place = { pos: 1, size: 1 };
const folder = (id: string): TreeRow => ({
  kind: "folder", key: folderRowKey(id), folder: { id } as Folder, depth: 0, open: true, hasChildren: true, count: 0, ...place,
});
const note = (id: string): TreeRow => ({ kind: "note", key: noteRowKey(id), id, depth: 1, ...place });
const rows: TreeRow[] = [folder("工作"), note("工作/甲.md"), note("工作/乙.md"), { kind: "group", key: "group:loose", label: "未归档" }, note("散页.md")];
const [work, first, second, , loose] = rows.map((row) => row.key);
const keys = (selection: { keys: ReadonlySet<string> }) => [...selection.keys];

describe("文件树多选", () => {
  it("增减一项，并把它记成连选的起点", () => {
    const one = toggleRow(NO_SELECTION, second);
    expect(one).toEqual({ keys: new Set([second]), anchor: second });
    expect(keys(toggleRow(toggleRow(one, loose), second))).toEqual([loose]);
  });

  it("连选含两头、跳过「未归档」，往上往下都行；起点不变，可以接着改范围", () => {
    const down = selectRange(rows, first, loose);
    expect(keys(down)).toEqual([first, second, loose]);
    expect(down.anchor).toBe(first);
    expect(keys(selectRange(rows, down.anchor, work))).toEqual([work, first]);
  });

  it("没有起点、或起点已经不在树里：只选点到的那行", () => {
    expect(selectRange(rows, null, second)).toEqual({ keys: new Set([second]), anchor: second });
    expect(selectRange(rows, "note:没了.md", second)).toEqual({ keys: new Set([second]), anchor: second });
  });

  it("收起文件夹、删掉笔记之后，看不见的不再算选中；没变就是同一份", () => {
    const all = selectRange(rows, work, loose);
    expect(pruneSelection(all, rows)).toBe(all);
    const collapsed = pruneSelection({ ...all, anchor: first }, [rows[0], rows[4]]);
    expect(collapsed).toEqual({ keys: new Set([work, loose]), anchor: null });
    expect(pruneSelection(anchorAt(first), rows)).toEqual(anchorAt(first));
  });

  it("文件夹改名、移动：选中的还是同一批", () => {
    const replace = (id: string) => id.replace(/^工作(?=\/|$)/, "归档/工作");
    expect(remapSelection({ keys: new Set([work, second, loose]), anchor: second }, replace)).toEqual({
      keys: new Set(["folder:归档/工作", "note:归档/工作/乙.md", loose]),
      anchor: "note:归档/工作/乙.md",
    });
  });

  it("取出来的顺序跟着树走，不跟着点的先后", () => {
    const picked = toggleRow(toggleRow(NO_SELECTION, loose), work);
    expect(selectedItems(picked, rows)).toEqual([{ kind: "folder", id: "工作" }, { kind: "note", id: "散页.md" }]);
  });
});
