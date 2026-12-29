/** 桌面后端：IPC 报错的前缀要去掉，「不存在」才认得出来（opennote/main#119）。 */
import { describe, expect, it } from "vitest";
import type { OpennoteBridge } from "../desktop/bridge";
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
