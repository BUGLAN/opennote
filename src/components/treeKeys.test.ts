import { describe, expect, it } from "vitest";
import type { Folder } from "../data/types";
import { folderRowKey, noteRowKey, type TreeRow } from "./fileTreeRows";
import { isTreeKey, neighborKey, tabStopIndex, treeKeyAction } from "./treeKeys";

function folder(id: string, depth: number, open: boolean, hasChildren = true): TreeRow {
  return { kind: "folder", key: folderRowKey(id), folder: { id } as Folder, depth, open, hasChildren, count: 0, pos: 1, size: 1 };
}

function note(id: string, depth: number): TreeRow {
  return { kind: "note", key: noteRowKey(id), id, depth, pos: 1, size: 1 };
}

const rows: TreeRow[] = [
  folder("a", 0, true), // 0
  folder("a/x", 1, true), // 1
  note("a/x/一", 2), // 2
  folder("a/y", 1, false), // 3
  note("a/二", 1), // 4
  folder("空", 0, true, false), // 5
  { kind: "group", key: "group:loose", label: "未归档" }, // 6
  note("散", 0), // 7
];

const focus = (index: number) => ({ kind: "focus", index });

describe("treeKeyAction", () => {
  it("上、下移一行，跳过「未归档」；到头不动", () => {
    expect(treeKeyAction(rows, 0, "ArrowDown")).toEqual(focus(1));
    expect(treeKeyAction(rows, 5, "ArrowDown")).toEqual(focus(7));
    expect(treeKeyAction(rows, 7, "ArrowUp")).toEqual(focus(5));
    expect(treeKeyAction(rows, 7, "ArrowDown")).toBeNull();
    expect(treeKeyAction(rows, 0, "ArrowUp")).toBeNull();
  });

  it("右：收着的展开，展开的进第一个子项，笔记和空文件夹不动", () => {
    expect(treeKeyAction(rows, 3, "ArrowRight")).toEqual({ kind: "expand", id: "a/y" });
    expect(treeKeyAction(rows, 0, "ArrowRight")).toEqual(focus(1));
    expect(treeKeyAction(rows, 2, "ArrowRight")).toBeNull();
    expect(treeKeyAction(rows, 5, "ArrowRight")).toBeNull();
  });

  it("左：展开的收起，其余回到父文件夹，顶层不动", () => {
    expect(treeKeyAction(rows, 1, "ArrowLeft")).toEqual({ kind: "collapse", id: "a/x" });
    expect(treeKeyAction(rows, 2, "ArrowLeft")).toEqual(focus(1));
    expect(treeKeyAction(rows, 3, "ArrowLeft")).toEqual(focus(0));
    // 前面隔着更深的行也找得到父文件夹。
    expect(treeKeyAction(rows, 4, "ArrowLeft")).toEqual(focus(0));
    expect(treeKeyAction(rows, 7, "ArrowLeft")).toBeNull();
    expect(treeKeyAction(rows, 5, "ArrowLeft")).toBeNull();
  });

  it("Home、End 到首尾，首尾是「未归档」时停在它旁边", () => {
    expect(treeKeyAction(rows, 4, "Home")).toEqual(focus(0));
    expect(treeKeyAction(rows, 4, "End")).toEqual(focus(7));
    expect(treeKeyAction(rows.slice(6), 1, "Home")).toEqual(focus(1));
  });

  it("回车、空格和字母不归它管；焦点不在行上时什么也不做", () => {
    for (const key of ["Enter", " ", "a", "Tab"]) {
      expect(isTreeKey(key)).toBe(false);
      expect(treeKeyAction(rows, 0, key)).toBeNull();
    }
    expect(treeKeyAction(rows, -1, "ArrowDown")).toBeNull();
    expect(treeKeyAction([], 0, "ArrowDown")).toBeNull();
  });
});

describe("tabStopIndex", () => {
  it("先认有焦点的行，再认当前笔记，再认第一行", () => {
    expect(tabStopIndex(rows, folderRowKey("a/y"), noteRowKey("散"))).toBe(3);
    expect(tabStopIndex(rows, null, noteRowKey("散"))).toBe(7);
    expect(tabStopIndex(rows, folderRowKey("没了"), noteRowKey("收着的"))).toBe(0);
    expect(tabStopIndex(rows.slice(6), null, null)).toBe(1);
    expect(tabStopIndex([], null, null)).toBe(-1);
  });
});

describe("neighborKey", () => {
  it("顶上来的那行；它是「未归档」就往下，后面没有了就往前", () => {
    expect(neighborKey(rows, 2)).toBe(noteRowKey("a/x/一"));
    expect(neighborKey(rows, 6)).toBe(noteRowKey("散"));
    expect(neighborKey(rows, 99)).toBe(noteRowKey("散"));
    expect(neighborKey(rows.slice(0, 7), 6)).toBe(folderRowKey("空"));
    expect(neighborKey([], 0)).toBeNull();
  });
});
