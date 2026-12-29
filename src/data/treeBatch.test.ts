import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryBackend } from "../lib/clip/testing/memoryBackend";
import type { WorkspaceRecord } from "./workspaces";

const h = vi.hoisted(() => ({ disk: null as unknown }));
vi.hoisted(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  });
});
vi.mock("./workspaces", async (original) => ({
  ...(await original<object>()),
  activeWorkspaceRecord: () => null,
  resolveBackend: async () => h.disk,
  setActiveWorkspace: () => undefined,
}));

import { closeWorkspace, flushAll, folderChoiceList, getLibrary, openWorkspace, renameNote, setStarred, updateNoteContent } from "./library";
import { commonParent, moveItems, topLevelItems, trashItems, type TreeItem } from "./treeBatch";

const record: WorkspaceRecord = { id: "test", name: "临时笔记本", kind: "node", location: "unused", addedAt: 1, lastOpenedAt: 1 };
const note = (id: string): TreeItem => ({ kind: "note", id });
const folder = (id: string): TreeItem => ({ kind: "folder", id });
const notes = () => Object.keys(getLibrary().notes).sort();

let disk: MemoryBackend;

beforeEach(async () => {
  disk = new MemoryBackend();
  h.disk = disk;
  disk.seed("工作/甲.md", "# 甲\n");
  disk.seed("工作/乙.md", "# 乙\n");
  disk.seed("工作/图/附件.pdf", "pdf");
  disk.seed("生活/丙.md", "# 丙\n");
  disk.seed("散页.md", "# 散页\n");
  disk.seed("归档/旧.md", "# 旧\n");
  disk.seed("归档/深/附件.pdf", "pdf");
  await openWorkspace(record, { silent: true });
});
afterEach(async () => {
  await closeWorkspace();
  vi.restoreAllMocks();
});

describe("一批笔记和文件夹", () => {
  it("同时选中文件夹和它里面的东西时只算文件夹", () => {
    expect(topLevelItems([folder("工作"), note("工作/甲.md"), folder("工作/图"), note("散页.md")])).toEqual([folder("工作"), note("散页.md")]);
  });

  it("移动：整批搬过去，一次撤回，连不同的来处也各回各家", async () => {
    const result = await moveItems([folder("工作"), note("工作/甲.md"), note("生活/丙.md"), note("散页.md"), note("归档/旧.md")], "归档");
    expect(result).toMatchObject({ done: 3, failed: 0, warnings: [] });
    expect(notes()).toEqual(["归档/丙.md", "归档/工作/乙.md", "归档/工作/甲.md", "归档/散页.md", "归档/旧.md"]);
    expect(getLibrary().folders["归档/工作"].parentId).toBe("归档");

    expect(await result.undo()).toMatchObject({ done: 3, failed: 0 });
    expect(notes()).toEqual(["工作/乙.md", "工作/甲.md", "归档/旧.md", "散页.md", "生活/丙.md"]);
    expect(disk.text("工作/图/附件.pdf")).toBe("pdf");
  });

  it("有一项移不动：别的照样移，数得出来；撤销只管移成了的", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    disk.seed("归档/工作/占位.md", "已经有一个");
    const result = await moveItems([folder("工作"), note("散页.md")], "归档");
    expect(result).toMatchObject({ done: 1, failed: 1 });
    expect(getLibrary().error).toContain("目标文件夹已存在");
    expect(await result.undo()).toMatchObject({ done: 1, failed: 0 });
    expect(notes()).toContain("散页.md");
  });

  it("移到一半后面的笔记被改了名：接着移的是改名之后的那篇", async () => {
    const move = disk.move.bind(disk);
    let renamed: Promise<void> | null = null;
    vi.spyOn(disk, "move").mockImplementation(async (from, to) => {
      if (from === "散页.md" && !renamed) {
        renamed = renameNote("生活/丙.md", "丙改");
        await renamed;
      }
      await move(from, to);
    });
    expect(await moveItems([note("散页.md"), note("生活/丙.md")], "归档")).toMatchObject({ done: 2, failed: 0 });
    expect(notes()).toContain("归档/丙改.md");
  });

  it("图片没跟上的告警收在一起返回", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const name of ["甲", "乙"]) updateNoteContent(`工作/${name}.md`, "![图](../.assets/图.png)", { immediate: true });
    await flushAll();
    const write = disk.writeText.bind(disk);
    vi.spyOn(disk, "writeText").mockImplementation(async (path, text) => {
      if (path.startsWith("归档/深/")) throw new Error("磁盘满了");
      await write(path, text);
    });
    const result = await moveItems([note("工作/甲.md"), note("工作/乙.md")], "归档/深");
    expect(result.done).toBe(2);
    expect(result.warnings).toHaveLength(2);
  });

  it("移到回收站：文件夹连同附件一起，一次撤回，星标也回来", async () => {
    setStarred("工作/甲.md", true);
    const result = await trashItems([folder("工作"), note("工作/甲.md"), note("散页.md")]);
    expect(result).toMatchObject({ done: 2, failed: 0 });
    expect(notes()).toEqual(["归档/旧.md", "生活/丙.md"]);
    expect(Object.keys(getLibrary().trash)).toHaveLength(3);

    expect(await result.undo()).toMatchObject({ done: 2, failed: 0 });
    expect(notes()).toEqual(["工作/乙.md", "工作/甲.md", "归档/旧.md", "散页.md", "生活/丙.md"]);
    expect(getLibrary().trash).toEqual({});
    expect(getLibrary().notes["工作/甲.md"].starred).toBe(true);
    expect(getLibrary().notes["工作/乙.md"].starred).toBeFalsy();
    expect(disk.text("工作/图/附件.pdf")).toBe("pdf");
  });

  it("撤回时原处已经有同名文件夹：带序号放回，不覆盖", async () => {
    const result = await trashItems([folder("工作")]);
    disk.seed("工作/新的.md", "# 新的\n");
    expect(await result.undo()).toMatchObject({ done: 1, failed: 0 });
    expect(notes()).toEqual(expect.arrayContaining(["工作/新的.md", "工作 2/甲.md"]));
  });

  it("选目标时：都在同一个文件夹里才有「当前」", () => {
    expect(commonParent([note("工作/甲.md"), folder("工作/图")])).toBe("工作");
    expect(commonParent([note("散页.md"), folder("工作")])).toBeNull();
    expect(commonParent([note("散页.md"), note("工作/甲.md")])).toBeUndefined();
    expect(folderChoiceList(undefined).some((choice) => choice.disabled)).toBe(false);
  });
});
