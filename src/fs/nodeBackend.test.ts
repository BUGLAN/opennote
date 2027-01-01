/** 桌面后端：IPC 报错的前缀要去掉，「不存在」才认得出来（opennote/main#119）；权限没保住要说出来。 */
import { afterEach, describe, expect, it } from "vitest";
import type { OpennoteBridge } from "../desktop/bridge";
import { toastStore } from "../lib/toast";
import { readGitignoreText } from "../sync/ignore";
import { createNodeBackend } from "./nodeBackend";

/** `ipcRenderer.invoke` 在主进程抛错时给渲染层的样子（Electron 44 实测）。 */
function backendFailing(message: string) {
  const readText = async (): Promise<string> => {
    throw new Error(`Error invoking remote method 'opennote:fs:readText': Error: ${message}`);
  };
  return createNodeBackend("/笔记", { fs: { readText } } as unknown as OpennoteBridge);
}

describe("createNodeBackend", () => {
  it("报错是主进程说的原话", async () => {
    await expect(backendFailing("找不到：a.md").readText("a.md")).rejects.toThrow(/^找不到：a\.md$/);
  });

  it("没有 .gitignore 不算读不出来；没有权限才算", async () => {
    const missing = backendFailing("找不到：.gitignore");
    await expect(readGitignoreText((path) => missing.readText(path))).resolves.toBe("");
    const denied = backendFailing("读取失败：.gitignore（EACCES）");
    await expect(readGitignoreText((path) => denied.readText(path))).rejects.toThrow("读取失败：.gitignore（EACCES）");
  });
});

describe("保存之后文件权限变了", () => {
  afterEach(() => toastStore.set([]));

  it.each([
    [true, []],
    [false, ["已保存，但没能保持原来的文件权限：a.md"]],
  ])("权限保住了（%s）", async (samePermissions, messages) => {
    const saved = async () => ({ samePermissions });
    const backend = createNodeBackend("/笔记", { fs: { writeText: saved, writeBytes: saved } } as unknown as OpennoteBridge);
    await backend.writeText("日记/a.md", "字");
    expect(toastStore.get().map((toast) => toast.message)).toEqual(messages);
    await backend.writeBytes("日记/a.md", new Uint8Array([1]));
    expect(toastStore.get()).toHaveLength(messages.length * 2);
  });
});

it("列目录不含 macOS 的附属文件（opennote/main#157）", async () => {
  const entry = (name: string) => ({ name, kind: "file" as const, size: 1, mtimeMs: 1 });
  const list = async () => [entry("a.md"), entry("._a.md"), entry("._日记"), entry(".gitignore"), entry("_草稿.md")];
  const backend = createNodeBackend("/笔记", { fs: { list } } as unknown as OpennoteBridge);
  expect((await backend.list("")).map((item) => item.name)).toEqual(["a.md", ".gitignore", "_草稿.md"]);
});
