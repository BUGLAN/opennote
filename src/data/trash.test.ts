/** 同步层放进回收站的那一步：重名、只差大小写、附件引用改写。整条链路在 `sync/syncTrash.test.ts`。 */
import { describe, expect, it, vi } from "vitest";
import { createHandleBackend } from "../fs/handleBackend";
import { MemoryFileSystem } from "../fs/testing/memoryHandles";
import { moveNoteToTrash } from "./trash";

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

/** 浏览器本地存储：目录区分大小写，移动却不许落在只差大小写的名字旁边。 */
function browser(files: Record<string, string | Uint8Array>) {
  const disk = new MemoryFileSystem();
  for (const [path, content] of Object.entries(files)) disk.seedFile(path, content);
  return { disk, backend: createHandleBackend(disk.root, "opfs") };
}

describe("moveNoteToTrash", () => {
  it("回收站里已有只差大小写的一篇 ⇒ 换个名字，两篇都在", async () => {
    const { disk, backend } = browser({ "a.md": "小写", ".opennote/trash/A.md": "大写", ".opennote/history/a.md/1-auto.md": "旧稿" });
    expect(await moveNoteToTrash(backend, "a.md", enc("小写"))).toBe(".opennote/trash/a 2.md");
    expect(disk.paths("file")).toEqual([".opennote/history/.opennote/trash/a 2.md/1-auto.md", ".opennote/trash/A.md", ".opennote/trash/a 2.md"]);
  });

  it("同名的已经有很多篇 ⇒ 接着往后编号，一篇都不覆盖", async () => {
    const files: Record<string, string> = { "a.md": "新的", ".opennote/trash/a.md": "1" };
    for (let index = 2; index <= 40; index += 1) files[`.opennote/trash/a ${index}.md`] = String(index);
    const { disk, backend } = browser(files);
    expect(await moveNoteToTrash(backend, "a.md", enc("新的"))).toBe(".opennote/trash/a 41.md");
    expect(disk.paths("file")).toHaveLength(41);
    expect(disk.readText(".opennote/trash/a 40.md")).toBe("40");
  });

  it("移不动 ⇒ 抛出原来的错误，原文件和它的历史都没动", async () => {
    const { disk, backend } = browser({ "a.md": "正文", ".opennote/history/a.md/1-auto.md": "旧稿" });
    const before = disk.paths("file");
    await expect(moveNoteToTrash({ ...backend, move: async () => { throw new Error("文件被占用"); } }, "a.md", enc("正文"))).rejects.toThrow("文件被占用");
    expect(disk.paths("file")).toEqual(before);
  });

  it("不是合法 UTF-8 的一个字节都不改；引用改不成也不算移动失败", async () => {
    const raw = new Uint8Array([0xff, 0xfe, ...enc("![x](.assets/x.png)")]);
    const { disk, backend } = browser({ "乱码.md": raw, "图.md": "![x](.assets/x.png)" });
    await moveNoteToTrash(backend, "乱码.md", raw);
    expect(disk.readFile(".opennote/trash/乱码.md")).toEqual(raw);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const readOnly = { ...backend, writeBytes: async () => { throw new Error("磁盘满了"); } };
    expect(await moveNoteToTrash(readOnly, "图.md", enc("![x](.assets/x.png)"))).toBe(".opennote/trash/图.md");
    expect(disk.readText(".opennote/trash/图.md")).toBe("![x](.assets/x.png)");
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
