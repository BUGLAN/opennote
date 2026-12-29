import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { LibraryState } from "../data/library";
import type { Folder, Id, Note } from "../data/types";
import { createTreeRows, flattenTree, noteRowKey, type TreeRow, type TreeRowsInput } from "./fileTreeRows";

function folder(id: Id): Folder {
  const slash = id.lastIndexOf("/");
  return { id, name: id.slice(slash + 1), parentId: slash < 0 ? null : id.slice(0, slash) } as Folder;
}

function note(id: Id, updatedAt: number, patch: Partial<Note> = {}): Note {
  const slash = id.lastIndexOf("/");
  return {
    id,
    title: id.slice(slash + 1).replace(/\.md$/, ""),
    content: "",
    folderId: slash < 0 ? null : id.slice(0, slash),
    tags: [],
    createdAt: updatedAt,
    updatedAt,
    ...patch,
  } as Note;
}

function library(folders: Folder[], notes: Note[]): LibraryState {
  return {
    folders: Object.fromEntries(folders.map((entry) => [entry.id, entry])),
    notes: Object.fromEntries(notes.map((entry) => [entry.id, entry])),
  } as LibraryState;
}

/** 一行一个字符串：缩进 = 层级，`+` 展开、`-` 收起，收起时带数量。 */
function draw(rows: TreeRow[]): string[] {
  return rows.map((row) => {
    if (row.kind === "group") return `[${row.label}]`;
    const pad = "  ".repeat(row.depth);
    if (row.kind === "note") return `${pad}${row.id}`;
    return `${pad}${row.open ? "+" : "-"}${row.folder.name}${row.count ? ` ${row.count}` : ""}${row.hasChildren ? "" : " 空"}`;
  });
}

const base = library(
  ["b", "a", "a/x", "a/x/深", "z"].map(folder),
  [note("a/一.md", 1), note("a/二.md", 2), note("a/x/三.md", 3), note("a/x/深/四.md", 4), note("b/五.md", 5), note("散.md", 6)],
);
const input = (patch: Partial<TreeRowsInput> = {}): TreeRowsInput => ({
  library: base,
  sort: "updated",
  expanded: [],
  collapsed: [],
  filter: null,
  ...patch,
});

describe("flattenTree", () => {
  it("全部收起：只有顶层文件夹（带子孙笔记数）和未归档的笔记", () => {
    expect(draw(flattenTree(input()))).toEqual(["-a 4", "-b 1", "-z 空", "[未归档]", "散.md"]);
  });

  it("展开的文件夹：先子文件夹、后笔记，按设置排序；收着的祖先底下不出行", () => {
    expect(draw(flattenTree(input({ expanded: ["a", "a/x/深"] })))).toEqual([
      "+a",
      "  -x 2",
      "  a/二.md",
      "  a/一.md",
      "-b 1",
      "-z 空",
      "[未归档]",
      "散.md",
    ]);
    expect(draw(flattenTree(input({ expanded: ["a", "a/x", "a/x/深"], sort: "created" }))).slice(0, 5)).toEqual([
      "+a",
      "  +x",
      "    +深",
      "      a/x/深/四.md",
      "    a/x/三.md",
    ]);
  });

  it("没有文件夹时不标「未归档」", () => {
    expect(draw(flattenTree(input({ library: library([], [note("散.md", 1)]) })))).toEqual(["散.md"]);
  });

  it("搜索：只留可见集合，默认展开，手动收起过的仍然收着", () => {
    const filter = { folders: new Set(["a", "a/x"]), notes: new Set(["a/x/三.md", "a/一.md"]) };
    expect(draw(flattenTree(input({ filter })))).toEqual(["+a", "  +x", "    a/x/三.md", "  a/一.md"]);
    expect(draw(flattenTree(input({ filter, collapsed: ["a/x"] })))).toEqual(["+a", "  -x 2", "  a/一.md"]);
    // 平时的展开名单在搜索时不算数，反过来也一样。
    expect(draw(flattenTree(input({ filter, collapsed: ["a"], expanded: ["a"] })))).toEqual(["-a 4"]);
  });
});

describe("createTreeRows：结构没变就复用同一个数组", () => {
  const edit = (state: LibraryState, id: Id, patch: Partial<Note>): LibraryState => ({
    ...state,
    notes: { ...state.notes, [id]: { ...state.notes[id], ...patch } },
  });

  it("打字：第一下可能把笔记顶到最前，之后每一键都是同一个数组", () => {
    const rowsOf = createTreeRows();
    const args = input({ expanded: ["a"] });
    const first = rowsOf(args);
    const moved = edit(base, "a/一.md", { content: "x", updatedAt: 100 });
    const second = rowsOf({ ...args, library: moved });
    expect(second).not.toBe(first);
    expect(draw(second).slice(2, 4)).toEqual(["  a/一.md", "  a/二.md"]);

    const third = rowsOf({ ...args, library: edit(moved, "a/一.md", { content: "xy", updatedAt: 101 }) });
    expect(third).toBe(second);
  });

  it("按标题 / 创建时间排时，打字不影响位置；改了标题才重算", () => {
    for (const sort of ["title", "created"] as const) {
      const rowsOf = createTreeRows();
      const args = input({ expanded: ["a"], sort });
      const first = rowsOf(args);
      const typed = edit(base, "a/一.md", { content: "x", updatedAt: 100 });
      expect(rowsOf({ ...args, library: typed })).toBe(first);
    }
    const rowsOf = createTreeRows();
    const args = input({ expanded: ["a"], sort: "title" });
    const first = rowsOf(args);
    expect(rowsOf({ ...args, library: edit(base, "a/一.md", { title: "改" }) })).not.toBe(first);
  });

  it("复用的结果和重新算的一致：新增、删除、移动、展开收起、换搜索词都重算", () => {
    const rowsOf = createTreeRows();
    let args = input({ expanded: ["a", "b"] });
    const step = (patch: Partial<TreeRowsInput>): void => {
      args = { ...args, ...patch };
      expect(draw(rowsOf(args))).toEqual(draw(flattenTree(args)));
    };
    step({});
    step({ library: library(Object.values(base.folders), [...Object.values(base.notes), note("a/六.md", 7)]) });
    step({ library: base });
    step({ library: edit(base, "a/二.md", { folderId: "b" }) });
    step({ library: edit(edit(base, "a/一.md", { updatedAt: 50 }), "a/二.md", { updatedAt: 60 }) });
    step({ library: edit(edit(base, "a/一.md", { updatedAt: 90 }), "a/二.md", { updatedAt: 80 }) });
    step({ expanded: ["b"] });
    step({ filter: { folders: new Set(["a"]), notes: new Set(["a/一.md"]) } });
    step({ collapsed: ["a"] });
    step({ filter: null });
  });
});

describe("同级里的第几个、共几个（读屏用）", () => {
  /** `层级 第几/共几`，层级从 1 数。 */
  const places = (rows: TreeRow[]): string[] =>
    rows.map((row) => (row.kind === "group" ? "-" : `${row.depth + 1} ${row.pos}/${row.size}`));

  it("文件夹和笔记一起数，未归档的笔记和顶层文件夹是同级", () => {
    const rows = flattenTree(input({ expanded: ["a", "a/x"] }));
    expect(draw(rows)).toEqual([
      "+a", "  +x", "    -深 1", "    a/x/三.md", "  a/二.md", "  a/一.md", "-b 1", "-z 空", "[未归档]", "散.md",
    ]);
    expect(places(rows)).toEqual(["1 1/4", "2 1/3", "3 1/2", "3 2/2", "2 2/3", "2 3/3", "1 2/4", "1 3/4", "-", "1 4/4"]);
  });

  it("搜索时只数看得见的", () => {
    const filter = { folders: new Set(["a"]), notes: new Set(["a/一.md", "散.md"]) };
    expect(places(flattenTree(input({ filter })))).toEqual(["1 1/2", "2 1/1", "-", "1 2/2"]);
  });
});

describe("侧栏只有这一份行数组", () => {
  const sidebar = readFileSync(new URL("./Sidebar.tsx", import.meta.url), "utf8");

  it("平时和搜索都由 TreeBody 从行数组里取可视的行，不再一层层递归", () => {
    expect(sidebar).toContain("useState(createTreeRows)");
    expect(sidebar).toContain("indices.map(");
    expect(sidebar.match(/<FolderBranch\b/g)).toHaveLength(1);
    expect(noteRowKey("a")).toBe("note:a");
  });
});
