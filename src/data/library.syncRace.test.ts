/**
 * 同步写盘与编辑器保存撞在一起：谁先谁后都不能丢字，也不能没有痕迹。
 *
 * 这里接的是真接线 —— 库层打开的那个后端（带写入通知和排队）直接交给同步，
 * 只有磁盘和远端是内存里的。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRecord } from "./workspaces";
import { createHarness, MockBackend, settle } from "./libraryTestHarness";

const harness = createHarness();
const { backends, records } = harness;

vi.mock("./workspaces", () => ({
  activeWorkspaceRecord: () => null,
  resolveBackend: async (record: WorkspaceRecord) => backends.get(record.id),
  setActiveWorkspace: () => undefined,
}));

import type { FileSystemBackend } from "../fs/types";
import { createBackendSyncFiles } from "../sync/backendFiles";
import { createHashCache } from "../sync/hashCache";
import { setUnsavedEditKeeper } from "../sync/mode";
import { createMemoryProvider, type MemoryProvider } from "../sync/providers/memory";
import { createSyncSession, type SyncSession } from "../sync/session";
import { createSyncLedger } from "../sync/state";
import { keepUnsavedEdit } from "../sync/unsavedEdit";
import { applyExternalPaths, closeWorkspace, currentBackend, flushAll, getLibrary, openWorkspace, updateNoteContent } from "./library";
import { patchUi } from "./ui";

const NOTEBOOK = "11111111-2222-4333-8444-555555555555";

function sessionOn(backend: FileSystemBackend, provider: MemoryProvider): SyncSession {
  return createSyncSession({
    config: { enabled: true, baseUrl: "memory://", notebookId: NOTEBOOK, cryptoMode: "none", accountRef: "a" },
    ledger: createSyncLedger({ baseUrl: "memory://", notebookId: NOTEBOOK, cryptoMode: "none", protocolVersion: 1 }),
    provider,
    backend: createBackendSyncFiles({ backend }),
    hashCache: createHashCache("none"),
    notebookId: NOTEBOOK,
  });
}

/** 另一台设备 A（只有磁盘）+ 本机 B（开着编辑器），两边都已同步到 `files`。 */
async function twoDevices(files: Record<string, string>) {
  const provider = createMemoryProvider();
  const diskA = new MockBackend();
  for (const [path, text] of Object.entries(files)) diskA.seed(path, text);
  const a = sessionOn(diskA, provider);
  await a.syncNow();

  const diskB = harness.scenario("B", () => undefined);
  await openWorkspace(records.get("B")!, { silent: true });
  const b = sessionOn(currentBackend()!, provider);
  setUnsavedEditKeeper((edit) => b.runner.exclusive(() => keepUnsavedEdit(b, edit, { persist: async () => undefined })));
  await applyExternalPaths((await b.syncNow())!.appliedPaths);
  return { provider, diskA, a, diskB, b };
}

/** 本机取远端内容的途中（扫描之后、写盘之前）执行一次 `action`。 */
function duringDownload(provider: MemoryProvider, action: () => Promise<void>): void {
  const read = provider.read.bind(provider);
  provider.read = async (did) => {
    const result = await read(did);
    provider.read = read;
    await action();
    return result;
  };
}

beforeEach(async () => {
  harness.reset();
  setUnsavedEditKeeper(null);
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  patchUi({ autoSave: "onFocusChange" });
  await closeWorkspace().catch(() => undefined);
});

afterEach(async () => {
  await closeWorkspace().catch(() => undefined);
  setUnsavedEditKeeper(null);
  vi.useRealTimers();
});

describe("扫描之后、写盘之前，用户保存了同一篇", () => {
  it("远端改了它 ⇒ 盘上和编辑器都还是用户的字，列为冲突，下一轮仍然挂着", async () => {
    const { provider, diskA, a, diskB, b } = await twoDevices({ "a.md": "base" });
    diskA.seed("a.md", "A 的一行");
    await a.syncNow();

    duringDownload(provider, async () => {
      updateNoteContent("a.md", "B 在同步途中写的一整段");
      await flushAll();
    });
    const result = (await b.syncNow())!;
    await applyExternalPaths(result.appliedPaths);

    expect(diskB.text("a.md")).toBe("B 在同步途中写的一整段");
    expect(getLibrary().notes["a.md"]?.content).toBe("B 在同步途中写的一整段");
    expect(result.pulled).toBe(0);
    expect(result.conflicts.map((item) => [item.path, item.kind])).toEqual([["a.md", "both-modified"]]);
    const again = (await b.syncNow())!;
    expect(again.pushed).toBe(0);
    expect(again.conflicts.map((item) => item.path)).toEqual(["a.md"]);
  });

  it("远端删了它 ⇒ 不删，列为冲突；同一轮里没动过的照常删", async () => {
    const { provider, diskA, a, diskB, b } = await twoDevices({ "x.md": "v1", "y.md": "v1", "没动过.md": "v1" });
    await diskA.remove("x.md");
    await diskA.remove("没动过.md");
    diskA.seed("y.md", "v2");
    await a.syncNow();

    duringDownload(provider, async () => {
      updateNoteContent("x.md", "B 正在写的重要内容");
      await flushAll();
    });
    const result = (await b.syncNow())!;

    expect(diskB.text("x.md")).toBe("B 正在写的重要内容");
    expect(result.conflicts.map((item) => [item.path, item.kind])).toEqual([["x.md", "deleted-remotely-modified-locally"]]);
    expect(diskB.text("没动过.md")).toBeUndefined();
    expect(diskB.text("y.md")).toBe("v2");
    expect(result.deletedPaths).toEqual(["没动过.md"]);
  });

  it("远端新增一篇、本机恰好也新建了同名的 ⇒ 不覆盖，列为冲突", async () => {
    const { provider, diskA, a, diskB, b } = await twoDevices({ "a.md": "base" });
    diskA.seed("新.md", "A 新建的");
    await a.syncNow();

    duringDownload(provider, () => currentBackend()!.writeText("新.md", "B 新建的"));
    const result = (await b.syncNow())!;

    expect(diskB.text("新.md")).toBe("B 新建的");
    expect(result.conflicts.map((item) => [item.path, item.kind])).toEqual([["新.md", "both-modified"]]);
  });
});

describe("写盘与保存挨在一起", () => {
  it("写盘之后、记账之前又保存了一次 ⇒ 这次保存会被推送", async () => {
    const { diskA, a, diskB, b } = await twoDevices({ "a.md": "1" });
    diskA.seed("a.md", "2");
    await a.syncNow();

    const write = diskB.writeBytes.bind(diskB);
    diskB.writeBytes = async (path, bytes) => {
      await write(path, bytes);
      diskB.writeBytes = write;
      diskB.seed(path, "2 + B 的保存");
    };
    await b.syncNow();
    expect((await b.syncNow())!.pushedPaths).toEqual(["a.md"]);
    await a.syncNow();
    expect(diskA.text("a.md")).toBe("2 + B 的保存");
  });

  it("同步正在写这一篇时用户保存 ⇒ 不会悄悄盖掉远端那一版：用户的字留在编辑器和盘上，列为冲突", async () => {
    const { diskA, a, diskB, b } = await twoDevices({ "a.md": "base" });
    diskA.seed("a.md", "A 改的一整版内容");
    await a.syncNow();

    let saving: Promise<void> | null = null;
    const write = diskB.writeBytes.bind(diskB);
    diskB.writeBytes = async (path, bytes) => {
      diskB.writeBytes = write;
      // 核对已经做完、字节还没写下去：此刻开始保存，必须排在后面。
      updateNoteContent("a.md", "B 的字");
      saving = flushAll();
      await settle();
      await write(path, bytes);
    };
    await b.syncNow();
    await saving;

    expect(getLibrary().notes["a.md"]?.content).toBe("B 的字");
    expect(diskB.text("a.md")).toBe("B 的字");
    const again = (await b.syncNow())!;
    expect(again.pushed).toBe(0);
    expect(again.conflicts.map((item) => [item.path, item.kind])).toEqual([["a.md", "both-modified"]]);
    await a.syncNow();
    expect(diskA.text("a.md")).toBe("A 改的一整版内容");
  });
});
