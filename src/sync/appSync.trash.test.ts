/**
 * 同步删掉的笔记进回收站：应用这一半（真的 `library` + `appSync` + 真磁盘，另一台设备也是真会话）。
 * 侧栏、回收站计数、标签页跟着变，恢复之后不会又被删掉，也不会因此多跑一轮。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CryptoMode } from "../../shared/contract";
import type { WorkspaceRecord } from "../data/workspaces";
import type { AttachWorkspaceSyncOptions } from "./attach";
import { createMemoryProvider, type MemoryProvider } from "./providers/memory";

const h = vi.hoisted(() => ({ provider: null as unknown, backend: null as unknown, encRoot: null as Uint8Array | null }));
vi.hoisted(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  });
});
vi.mock("./account", () => ({
  createRemoteNotebook: async () => { throw new Error("用不到"); },
  currentCredentials: () => ({ server: "http://sync.test", token: "t", accountId: "x" }),
  currentEncRoot: () => h.encRoot,
  devicePlatform: () => "desktop",
  loadAccount: async () => undefined,
  onAccountChange: () => () => undefined,
  remoteNotebooks: async () => [],
  reportSessionProblem: () => undefined,
}));
vi.mock("./attach", async (original) => {
  const real = await original<typeof import("./attach")>();
  return {
    ...real,
    attachWorkspaceSync: (options: AttachWorkspaceSyncOptions) =>
      real.attachWorkspaceSync({ ...options, provider: h.provider as never, realtime: false, deviceId: "0".repeat(32) }),
  };
});
vi.mock("../data/workspaces", async (original) => ({
  ...(await original<object>()),
  activeWorkspaceRecord: () => null,
  resolveBackend: async () => h.backend,
  setActiveWorkspace: () => undefined,
}));

import { closeWorkspace, flushAll, getLibrary, listSnapshotMeta, openNote, openWorkspace, readSnapshotContent, restoreNote, trashNote, updateNoteContent } from "../data/library";
import { getUi, patchUi } from "../data/ui";
import { TRASH_DIR } from "../fs/paths";
import { closeWorkspaceSync, manualSync, openWorkspaceSync, resolveConflict, resolvePendingDeletions, syncUiStore } from "./appSync";
import { device, ENC_ROOT, NOTEBOOK, realDisk, removeDisks, type Device } from "./trashDevice.test-helper";

let provider: MemoryProvider;
let other: Device;
let here: Awaited<ReturnType<typeof realDisk>>;
let counter = 0;

const notes = () => Object.keys(getLibrary().notes).sort();
const trash = () => Object.keys(getLibrary().trash).map((path) => path.slice(TRASH_DIR.length + 1)).sort();
const historyOf = async (id: string) => Promise.all((await listSnapshotMeta(id)).map((item) => readSnapshotContent(item)));

async function sync(): Promise<void> {
  await manualSync();
  await vi.waitFor(() => expect(syncUiStore.get().status?.phase).toBe("idle"));
}

beforeEach(() => patchUi({ autoSave: "onFocusChange" }));
afterEach(async () => {
  await closeWorkspaceSync();
  await closeWorkspace();
  await removeDisks();
});

describe.each<CryptoMode>(["none", "user-key"])("应用里（%s）", (cryptoMode) => {
  /** 另一台设备先建好这些笔记，本机打开并同步下来。 */
  async function open(files: Record<string, string>): Promise<void> {
    provider = createMemoryProvider({ cryptoMode });
    h.provider = provider;
    h.encRoot = cryptoMode === "none" ? null : ENC_ROOT;
    other = await device(provider, cryptoMode);
    for (const [path, text] of Object.entries(files)) await other.write(path, text);
    await other.sync();
    here = await realDisk();
    h.backend = here.disk;
    const record: WorkspaceRecord = {
      id: "w", name: "w", kind: "node", location: `/trash-${counter += 1}`, addedAt: 1, lastOpenedAt: 1,
      sync: { enabled: true, baseUrl: "http://sync.test", notebookId: NOTEBOOK, cryptoMode, accountRef: "x" },
    };
    await openWorkspace(record, { silent: true });
    await openWorkspaceSync(record, here.disk);
    await sync();
    await vi.waitFor(() => expect(notes()).toEqual(Object.keys(files).sort()));
  }

  it("远端删了开着的一篇：侧栏里没了、回收站多一篇、标签关掉；恢复后历史还在，再同步也不会又被删", async () => {
    await open({ "日记/今天.md": "正文 ![x](../.assets/x.png)", "b.md": "b" });
    await here.seedHistory("日记/今天.md", "旧稿");
    openNote("日记/今天.md");
    openNote("b.md");
    await other.remove("日记/今天.md");
    await other.sync();
    await sync();
    await vi.waitFor(() => expect(trash()).toEqual(["日记/今天.md"]));
    expect(notes()).toEqual(["b.md"]);
    expect(getUi().tabs).toEqual(["b.md"]);
    const id = `${TRASH_DIR}/日记/今天.md`;
    expect(getLibrary().trash[id]).toMatchObject({ trashed: true, title: "今天", content: "正文 ![x](../../../.assets/x.png)" });
    expect(await historyOf(id)).toEqual(["旧稿"]);

    // 移进回收站不会自己再触发一轮（去抖 1.2 秒）。
    const rounds = vi.spyOn(provider, "changes");
    await new Promise((resolve) => setTimeout(resolve, 1600));
    expect(rounds).not.toHaveBeenCalled();

    await restoreNote(id);
    expect(trash()).toEqual([]);
    expect(getLibrary().notes["日记/今天.md"]?.content).toBe("正文 ![x](../.assets/x.png)");
    expect(await historyOf("日记/今天.md")).toEqual(["旧稿"]);
    await sync();
    await sync();
    expect(notes()).toEqual(["b.md", "日记/今天.md"]);
    await other.sync();
    expect(await other.files()).toEqual(["b.md", "日记/今天.md"]);
  });

  it("「远端已删 · 本地改过」选「用远端」⇒ 立刻出现在回收站里，历史打得开", async () => {
    await open({ "a.md": "原文", "b.md": "b" });
    updateNoteContent("a.md", "我改过");
    await flushAll();
    await other.remove("a.md");
    await other.sync();
    await sync();
    expect(await resolveConflict("a.md", "remote")).toMatchObject({ ok: true });
    expect(notes()).toEqual(["b.md"]);
    expect(trash()).toEqual(["a.md"]);
    expect(getLibrary().trash[`${TRASH_DIR}/a.md`]?.content).toBe("我改过");
    expect(await historyOf(`${TRASH_DIR}/a.md`)).toContain("我改过");
  });

  it("「本地已删 · 远端改过」选「用我的」：应用外删的 ⇒ 远端那一版进回收站；应用里删的 ⇒ 不重复放，那一版在它的历史里", async () => {
    await open({ "外.md": "原文", "里.md": "原文" });
    await here.remove("外.md");
    await trashNote("里.md");
    for (const path of ["外.md", "里.md"]) await other.write(path, "对方改过");
    await other.sync();
    await sync();
    for (const path of ["外.md", "里.md"]) expect(await resolveConflict(path, "local")).toMatchObject({ ok: true });
    expect(trash()).toEqual(["外.md", "里.md"].sort());
    expect(getLibrary().trash[`${TRASH_DIR}/外.md`]?.content).toBe("对方改过");
    expect(getLibrary().trash[`${TRASH_DIR}/里.md`]?.content).toBe("原文");
    expect(await historyOf(`${TRASH_DIR}/里.md`)).toEqual(["对方改过"]);
    await other.sync();
    expect(await other.files()).toEqual([]);
  });

  it("一次删很多篇（确认过删除保护、整库重扫刷新）⇒ 都在回收站里", async () => {
    const files = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`n${String(index).padStart(2, "0")}.md`, `第 ${index} 篇`]));
    await open(files);
    const gone = Object.keys(files).slice(0, 40);
    for (const path of gone) await other.remove(path);
    await other.sync();
    // 对方那边也要先确认。
    other.ledger.pendingDeletions = other.ledger.pendingDeletions!.map((item) => ({ ...item, decision: "delete" as const }));
    await other.sync();
    await sync();
    expect(trash()).toEqual([]);
    await resolvePendingDeletions("pull", gone, "delete");
    await vi.waitFor(() => expect(trash()).toEqual(gone));
    expect(notes()).toHaveLength(20);
  });

  it("远端删的那一刻编辑器里还有没落盘的字 ⇒ 字留着、列为冲突；盘上那一版在回收站里", async () => {
    await open({ "a.md": "原文" });
    updateNoteContent("a.md", "原文，刚敲的字");
    await other.remove("a.md");
    await other.sync();
    await sync();
    await vi.waitFor(() => expect(syncUiStore.get().last?.conflicts).toMatchObject([{ path: "a.md", kind: "deleted-remotely-modified-locally" }]));
    expect(getLibrary().notes["a.md"]?.content).toBe("原文，刚敲的字");
    expect(await here.read("a.md")).toBe("原文，刚敲的字");
    // 界面按路径逐条刷新：先留下字、列出冲突，再轮到回收站里那一条。
    await vi.waitFor(() => expect(trash()).toEqual(["a.md"]));
  });
});
