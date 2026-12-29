/** 打开笔记本时清掉上次没写完留下的临时文件（清理规则本身的用例在 `fs/tempFiles.test.ts`）。 */
import { afterEach, expect, it, vi } from "vitest";
import { createHandleBackend } from "../fs/handleBackend";
import { MemoryFileSystem } from "../fs/testing/memoryHandles";
import type { WorkspaceRecord } from "./workspaces";

const disk = new MemoryFileSystem();
vi.mock("./workspaces", () => ({
  activeWorkspaceRecord: () => null,
  resolveBackend: async () => createHandleBackend(disk.root, "opfs"),
  setActiveWorkspace: () => undefined,
}));

import { closeWorkspace, libraryStore, openWorkspace } from "./library";

afterEach(async () => {
  await closeWorkspace();
  vi.useRealTimers();
});

it("打开笔记本：留下的临时文件清掉，笔记照常打开", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 60 * 60 * 1000 });
  disk.seedFile("笔记.md", "正文");
  disk.seedFile(".笔记.md.opennote-zmw819r2.tmp", "");
  disk.seedFile(".opennote/.state.json.opennote-q1zlr5vd.tmp", "{}");
  vi.useRealTimers();
  const record: WorkspaceRecord = { id: "ws", name: "测试", kind: "opfs", location: "测试", addedAt: 0, lastOpenedAt: 0 };
  await openWorkspace(record, { silent: true });
  await vi.waitFor(() => expect(disk.paths("file").filter((path) => path.endsWith(".tmp"))).toEqual([]));
  expect(libraryStore.get().notes["笔记.md"]?.content).toBe("正文");
  expect(disk.readText("笔记.md")).toBe("正文");
});
