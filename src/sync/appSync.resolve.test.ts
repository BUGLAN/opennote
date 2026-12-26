/**
 * 冲突裁决的**应用层**接线（`appSync.resolveConflict` + 真的 `library`）：
 * 裁决后编辑器立即是新内容、放弃的那一份在历史面板里看得到也恢复得了。
 * 裁决本身的分支在 `resolution.test.ts`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { idForPath } from "../../shared/paths";
import type { MockBackend } from "../data/libraryTestHarness";
import type { WorkspaceRecord } from "../data/workspaces";
import type { AttachWorkspaceSyncOptions } from "./attach";
import type { MemoryProvider } from "./providers/memory";

const h = vi.hoisted(() => ({ backends: new Map<string, unknown>(), provider: null as unknown }));

vi.mock("../data/workspaces", async (original) => ({
  ...(await original<object>()),
  activeWorkspaceRecord: () => null,
  resolveBackend: async (record: { id: string }) => h.backends.get(record.id),
  setActiveWorkspace: () => undefined,
}));
vi.mock("./account", () => ({
  createRemoteNotebook: async () => undefined,
  currentCredentials: () => ({ server: "http://sync.test", token: "t", accountId: "a", email: "a@example.test", deviceName: "d" }),
  currentEncRoot: () => null,
  devicePlatform: () => "desktop",
  loadAccount: async () => undefined,
  onAccountChange: () => () => undefined,
  remoteNotebooks: async () => [],
  reportSessionProblem: () => undefined,
}));
// 远端换成内存 provider、不开实时流；其余接线（真的 attach / session / engine）原样跑。
vi.mock("./attach", async (original) => {
  const actual = await original<typeof import("./attach")>();
  return {
    ...actual,
    attachWorkspaceSync: (options: AttachWorkspaceSyncOptions) =>
      actual.attachWorkspaceSync({ ...options, provider: h.provider as never, realtime: false, deviceId: "d".repeat(32) }),
  };
});

import { createHarness } from "../data/libraryTestHarness";
import {
  closeWorkspace,
  flushAll,
  getLibrary,
  listSnapshotMeta,
  openWorkspace,
  readSnapshotContent,
  restoreSnapshot,
  updateNoteContent,
} from "../data/library";
import { patchUi } from "../data/ui";
import { sha256Hex } from "../lib/clip/hash";
import { closeWorkspaceSync, manualSync, openWorkspaceSync, resolveConflict, syncUiStore } from "./appSync";
import { createMemoryProvider } from "./providers/memory";

const harness = createHarness();
let provider: MemoryProvider;
let disk: MockBackend;

const editor = (path: string) => getLibrary().notes[path]?.content;
const conflicts = () => (syncUiStore.get().last?.conflicts ?? []).map((item) => item.path);
const remoteText = async (path: string) => {
  const read = await provider.read(idForPath(path));
  return read === null ? null : new TextDecoder().decode(read.bytes);
};
const setRemote = async (path: string, text: string) => provider.seed(idForPath(path), await sha256Hex(text), new TextEncoder().encode(text));
/** 历史面板里能看到的每一份「冲突中放弃的版本」。 */
const discarded = async (path: string) => {
  const list = (await listSnapshotMeta(path)).filter((item) => item.reason === "conflict");
  return Promise.all(list.map((item) => readSnapshotContent(item)));
};

/** 打开笔记本、同步出基线，再让每一篇两边各改一份（本机 = 「我的 …」，远端 = 「对方的 …」）。 */
async function openWithConflicts(paths: string[]): Promise<void> {
  disk = harness.scenario("nb", (backend) => paths.forEach((path) => backend.seed(path, `原文 ${path}`)));
  h.backends.set("nb", disk);
  const record: WorkspaceRecord = {
    ...harness.records.get("nb")!,
    sync: { enabled: true, baseUrl: "http://sync.test", notebookId: "11111111-2222-4333-8444-555555555555", cryptoMode: "none", accountRef: "a" },
  };
  await openWorkspace(record);
  await openWorkspaceSync(record, disk);
  await manualSync();
  for (const path of paths) {
    updateNoteContent(path, `我的 ${path}`);
    await setRemote(path, `对方的 ${path}`);
  }
  await flushAll();
  await manualSync();
  expect(conflicts().sort()).toEqual([...paths].sort());
}

beforeEach(() => {
  harness.reset();
  provider = createMemoryProvider();
  h.provider = provider;
  patchUi({ autoSave: "onWindowChange" });
});

afterEach(async () => {
  await closeWorkspaceSync();
  await closeWorkspace();
});

describe("裁决一条冲突", () => {
  it("用远端：编辑器立即是对方的内容；我的那份在历史里，能恢复回来", async () => {
    await openWithConflicts(["a.md"]);
    expect(await resolveConflict("a.md", "remote")).toEqual({ path: "a.md", ok: true });

    expect(editor("a.md")).toBe("对方的 a.md");
    expect(conflicts()).toEqual([]);
    expect(await discarded("a.md")).toEqual(["我的 a.md"]);

    const [snapshot] = (await listSnapshotMeta("a.md")).filter((item) => item.reason === "conflict");
    await restoreSnapshot({ ...snapshot!, content: (await readSnapshotContent(snapshot!))! });
    await flushAll();
    expect(disk.text("a.md")).toBe("我的 a.md");

    // 接着写不会被当成外部改动换掉。
    updateNoteContent("a.md", "我的 a.md，继续写");
    await flushAll();
    expect(editor("a.md")).toBe("我的 a.md，继续写");
    expect(disk.text("a.md")).toBe("我的 a.md，继续写");
  });

  it("用我的：远端是我的内容，对方那份在历史里", async () => {
    await openWithConflicts(["a.md"]);
    expect((await resolveConflict("a.md", "local")).ok).toBe(true);
    expect(await remoteText("a.md")).toBe("我的 a.md");
    expect(editor("a.md")).toBe("我的 a.md");
    expect(await discarded("a.md")).toEqual(["对方的 a.md"]);
  });

  it("编辑器里还有没落盘的字：「我的版本」是眼前这一份，不是盘上的旧稿", async () => {
    await openWithConflicts(["a.md", "b.md"]);
    updateNoteContent("a.md", "我的 a.md，刚敲的字");
    updateNoteContent("b.md", "我的 b.md，刚敲的字");
    expect((await resolveConflict("a.md", "remote")).ok).toBe(true);
    expect((await resolveConflict("b.md", "local")).ok).toBe(true);
    expect(await discarded("a.md")).toEqual(["我的 a.md，刚敲的字"]);
    expect(await remoteText("b.md")).toBe("我的 b.md，刚敲的字");
  });

  it("批量（逐条裁决）：每一篇都刷新、都留下放弃的那份", async () => {
    const paths = ["a.md", "b.md", "目录/c.md"];
    await openWithConflicts(paths);
    for (const path of paths) expect((await resolveConflict(path, "remote")).ok).toBe(true);
    for (const path of paths) {
      expect(editor(path)).toBe(`对方的 ${path}`);
      expect(await discarded(path)).toEqual([`我的 ${path}`]);
    }
  });

  it("历史写不进去：返回失败，编辑器、磁盘、远端和冲突清单都不动", async () => {
    await openWithConflicts(["a.md"]);
    const write = disk.writeBytes.bind(disk);
    disk.writeBytes = async (path, bytes) => {
      if (path.startsWith(".opennote/history/")) throw new Error("磁盘满了");
      await write(path, bytes);
    };
    for (const direction of ["remote", "local"] as const) {
      const outcome = await resolveConflict("a.md", direction);
      expect(outcome.ok).toBe(false);
      expect(outcome.error).toContain("磁盘满了");
    }
    expect(editor("a.md")).toBe("我的 a.md");
    expect(disk.text("a.md")).toBe("我的 a.md");
    expect(await remoteText("a.md")).toBe("对方的 a.md");
    expect(conflicts()).toEqual(["a.md"]);
  });
});
