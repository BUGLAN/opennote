/**
 * 编辑器里有没落盘的字，磁盘上却出现了别的版本（opennote/main#85）。
 *
 * 走真的 `library` + `appSync` + `attach` + 引擎，只把账号、远端和磁盘换成替身；
 * 「另一台设备」就是直接往远端替身里写。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workspaceStore, type WorkspaceRecord } from "../data/workspaces";
import { observeWrites } from "../fs/writeObserver";
import { MemoryBackend } from "../lib/clip/testing/memoryBackend";
import { idForPath } from "../../shared/paths";
import { createMemoryProvider, type MemoryProvider } from "./providers/memory";

const h = vi.hoisted(() => ({
  provider: null as unknown,
  backend: null as unknown,
  signedIn: true,
  accountChanged: () => undefined as void,
}));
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
  currentCredentials: () => (h.signedIn ? { server: "http://sync.test", token: "t", accountId: "x" } : null),
  currentEncRoot: () => null,
  devicePlatform: () => "desktop",
  loadAccount: async () => undefined,
  onAccountChange: (listener: () => void) => {
    h.accountChanged = listener;
    return () => undefined;
  },
  remoteNotebooks: async () => [],
  reportSessionProblem: () => undefined,
}));
vi.mock("./attach", async (original) => {
  const real = await original<typeof import("./attach")>();
  return {
    ...real,
    attachWorkspaceSync: (options: Parameters<typeof real.attachWorkspaceSync>[0]) =>
      real.attachWorkspaceSync({ ...options, provider: h.provider as never, realtime: false, deviceId: "0".repeat(32) }),
  };
});
vi.mock("../data/workspaces", async (original) => ({
  ...(await original<object>()),
  activeWorkspaceRecord: () => null,
  resolveBackend: async () => h.backend,
  setActiveWorkspace: () => undefined,
}));

import { applyExternalPaths, closeWorkspace, flushAll, getLibrary, listSnapshotMeta, openWorkspace, updateNoteContent } from "../data/library";
import { patchUi } from "../data/ui";
import { closeWorkspaceSync, manualSync, openWorkspaceSync, resolveConflict, setWorkspaceSyncEnabled, syncStatusBarInfo, syncUiStore } from "./appSync";
import { clearSyncHistory, syncHistoryStore } from "./history";
import { readSyncLedger } from "./state";

const NOTE = "a.md";
const DID = idForPath(NOTE);
let record: WorkspaceRecord;
/** 每个用例一个新位置：同步游标按位置记，换了远端替身不能沿用上一个用例的。 */
let counter = 0;
const newRecord = (): WorkspaceRecord => ({
  id: "w", name: "w", kind: "node", location: `/w${counter += 1}`, addedAt: 1, lastOpenedAt: 1,
  sync: { enabled: true, baseUrl: "http://sync.test", notebookId: "11111111-2222-4333-8444-555555555555", cryptoMode: "none", accountRef: "x" },
});

let provider: MemoryProvider;
let disk: MemoryBackend;

const editor = (): string | undefined => getLibrary().notes[NOTE]?.content;
const conflicts = () => syncUiStore.get().last?.conflicts ?? [];
const barLabel = () => syncStatusBarInfo(syncUiStore.get(), true)?.label ?? null;
const remoteText = async (): Promise<string | null> => {
  const read = await provider.read(DID);
  return read === null ? null : new TextDecoder().decode(read.bytes);
};
async function hashOf(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
/** 另一台设备改了这一篇。 */
async function otherDeviceWrites(text: string): Promise<void> {
  provider.seed(DID, await hashOf(text), new TextEncoder().encode(text));
}
/** 历史里存着的正文。 */
const history = (): (string | null)[] => disk.paths().filter((path) => path.startsWith(`.opennote/history/${NOTE}/`)).map((path) => disk.text(path));

async function open(): Promise<void> {
  const backend = observeWrites(disk);
  h.backend = backend;
  await openWorkspace(record, { silent: true });
  await openWorkspaceSync(record, backend);
  await manualSync();
  await vi.waitFor(() => expect(syncUiStore.get().status?.phase).toBe("idle"));
}
async function close(): Promise<void> {
  await closeWorkspaceSync();
  await closeWorkspace();
}

beforeEach(async () => {
  // 停笔才存（`afterDelay`）之外的那一档：落盘只由用例显式触发，不和定时器抢时序。
  patchUi({ autoSave: "onFocusChange" });
  h.signedIn = true;
  record = newRecord();
  clearSyncHistory(record.sync!.notebookId);
  provider = createMemoryProvider();
  h.provider = provider;
  disk = new MemoryBackend();
  await otherDeviceWrites("第一段");
  await open();
  await vi.waitFor(() => expect(editor()).toBe("第一段"));
});
afterEach(close);

describe("正在打字时远端改了同一篇", () => {
  beforeEach(async () => {
    updateNoteContent(NOTE, "第一段\n本机正在打的话");
    await otherDeviceWrites("第一段\n另一台加的一行");
    await manualSync();
    await vi.waitFor(() => expect(conflicts()).toEqual([{ path: NOTE, kind: "both-modified" }]));
  });

  it("编辑器的字不变，冲突面板和状态栏都有这一篇，两版都还在", async () => {
    expect(editor()).toBe("第一段\n本机正在打的话");
    expect(disk.text(NOTE)).toBe("第一段\n本机正在打的话");
    expect(getLibrary().dirty).toEqual({});
    expect(barLabel()).toBe("1 篇待处理");
    expect(await remoteText()).toBe("第一段\n另一台加的一行");
  });

  it("接着写、接着同步都不会盖掉远端，冲突一直在", async () => {
    updateNoteContent(NOTE, "第一段\n本机正在打的话，继续写");
    await flushAll();
    await manualSync();
    expect(await remoteText()).toBe("第一段\n另一台加的一行");
    await otherDeviceWrites("第一段\n另一台又改了");
    await manualSync();
    await manualSync();
    expect(editor()).toBe("第一段\n本机正在打的话，继续写");
    expect(disk.text(NOTE)).toBe("第一段\n本机正在打的话，继续写");
    expect(await remoteText()).toBe("第一段\n另一台又改了");
    expect(conflicts()).toEqual([{ path: NOTE, kind: "both-modified" }]);
  });

  it("冲突记在账本里：关掉重开还在", async () => {
    await close();
    expect((await readSyncLedger(disk))?.files[NOTE]?.pendingConflict).toMatchObject({
      kind: "both-modified",
      localId: await hashOf("第一段\n本机正在打的话"),
      remoteId: await hashOf("第一段\n另一台加的一行"),
    });
    await open();
    expect(conflicts()).toEqual([{ path: NOTE, kind: "both-modified" }]);
    expect(await remoteText()).toBe("第一段\n另一台加的一行");
  });

  it("裁决「用我的」⇒ 远端变成本机这一版，冲突消失", async () => {
    expect(await resolveConflict(NOTE, "local")).toMatchObject({ ok: true });
    expect(await remoteText()).toBe("第一段\n本机正在打的话");
    expect(conflicts()).toEqual([]);
    expect(barLabel()).toBeNull();
  });

  it("裁决「用远端」⇒ 磁盘变成对方那一版，冲突消失", async () => {
    expect(await resolveConflict(NOTE, "remote")).toMatchObject({ ok: true });
    expect(disk.text(NOTE)).toBe("第一段\n另一台加的一行");
    expect(await remoteText()).toBe("第一段\n另一台加的一行");
    expect(conflicts()).toEqual([]);
  });
});

describe("其他会撞上没落盘的字的情况", () => {
  it("远端删了这一篇 ⇒ 笔记和字都留着，记成「远端已删 · 本地改过」", async () => {
    updateNoteContent(NOTE, "第一段\n还没存的话");
    await provider.delete({ did: DID, baseHash: null });
    await manualSync();
    await vi.waitFor(() => expect(conflicts()).toEqual([{ path: NOTE, kind: "deleted-remotely-modified-locally" }]));
    expect(editor()).toBe("第一段\n还没存的话");
    expect(disk.text(NOTE)).toBe("第一段\n还没存的话");
    await manualSync();
    expect(await remoteText()).toBeNull();
    expect(conflicts()).toHaveLength(1);
  });

  it("磁盘上的新版是本机别的程序写的 ⇒ 先替它上传，冲突面板对比的就是这两版", async () => {
    updateNoteContent(NOTE, "第一段\n还没存的话");
    disk.seed(NOTE, "第一段\n别的编辑器写的");
    await flushAll();
    expect(editor()).toBe("第一段\n还没存的话");
    expect(disk.text(NOTE)).toBe("第一段\n还没存的话");
    expect(await remoteText()).toBe("第一段\n别的编辑器写的");
    expect(conflicts()).toEqual([{ path: NOTE, kind: "both-modified" }]);
    await manualSync();
    expect(await remoteText()).toBe("第一段\n别的编辑器写的");
  });

  it("同上，但这时断网 ⇒ 别的程序写的那一版进历史，冲突照样列出", async () => {
    updateNoteContent(NOTE, "第一段\n还没存的话");
    disk.seed(NOTE, "第一段\n别的编辑器写的");
    provider.setOffline(true);
    await flushAll();
    expect(disk.text(NOTE)).toBe("第一段\n还没存的话");
    expect(history()).toContain("第一段\n别的编辑器写的");
    expect((await listSnapshotMeta(NOTE)).map((item) => item.reason)).toContain("conflict");
    expect(conflicts()).toHaveLength(1);
  });

  it("记到一半时重新接上（旧账本已封口）⇒ 不算记下：磁盘那一版留在磁盘，编辑器的字进历史，不报错", async () => {
    updateNoteContent(NOTE, "第一段\n还没存的话");
    disk.seed(NOTE, "第一段\n别的编辑器写的");
    const put = provider.put;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => {
      provider.put = async (input) => {
        provider.put = put;
        resolve();
        await gate;
        return put(input);
      };
    });
    const flushing = flushAll();
    await entered;
    await closeWorkspaceSync();
    await openWorkspaceSync(record, h.backend as never);
    release();
    await flushing;
    expect(disk.text(NOTE)).toBe("第一段\n别的编辑器写的");
    expect(history()).toContain("第一段\n还没存的话");
    expect((await readSyncLedger(disk))?.files[NOTE]?.pendingConflict).toBeUndefined();
    expect((syncHistoryStore.get()[record.sync!.notebookId] ?? []).filter((item) => item.kind !== "synced")).toEqual([]);
  });

  it("编辑器的内容写不进磁盘 ⇒ 报错、字还在、账本里不留半条冲突", async () => {
    updateNoteContent(NOTE, "第一段\n还没存的话");
    disk.seed(NOTE, "第一段\n别的编辑器写的");
    disk.denyWrite.add(NOTE);
    await expect(flushAll()).rejects.toThrow("EACCES");
    expect(editor()).toBe("第一段\n还没存的话");
    expect(getLibrary().error).not.toBeNull();
    disk.denyWrite.clear();
    expect((await readSyncLedger(disk))?.files[NOTE]?.pendingConflict).toBeUndefined();
  });

  it("本机别的程序删掉了文件 ⇒ 和没开同步一样，不当成远端删除", async () => {
    updateNoteContent(NOTE, "第一段\n还没存的话");
    await disk.remove(NOTE);
    await applyExternalPaths([NOTE]);
    expect(editor()).toBeUndefined();
    expect(conflicts()).toEqual([]);
  });
});

describe("正在记冲突时又请求了一轮，这一轮还排着就停掉同步", () => {
  const syncHistory = () => syncHistoryStore.get()[record.sync!.notebookId] ?? [];

  /** 停在「替别的程序写的那一版上传」这一步，后面排上一轮手动同步。`calls` 记下此后向远端发的请求。 */
  async function queueBehindKeep() {
    updateNoteContent(NOTE, "第一段\n还没存的话");
    disk.seed(NOTE, "第一段\n别的编辑器写的");
    disk.seed("b.md", "等着推的另一篇");
    const calls: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    let gated = true;
    for (const name of ["tree", "read", "put", "delete", "changes", "checkpoint"] as const) {
      const real = provider[name] as (...args: unknown[]) => Promise<unknown>;
      (provider as unknown as Record<string, unknown>)[name] = async (...args: unknown[]) => {
        calls.push(name);
        if (name === "put" && gated) {
          gated = false;
          enter();
          await gate;
        }
        return real(...args);
      };
    }
    const flushing = flushAll();
    await entered;
    const queued = manualSync();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual(["put"]);
    return { calls, release, flushing, queued };
  }

  it.each<[string, () => Promise<unknown> | void]>([
    ["关掉笔记本", () => closeWorkspaceSync()],
    ["直接切到另一个笔记本", async () => {
      // 新笔记本接到自己的远端，不和旧的混着数请求。
      h.provider = createMemoryProvider();
      await openWorkspaceSync({ ...newRecord(), id: "other" }, observeWrites(new MemoryBackend()));
    }],
    ["退出登录", () => {
      h.signedIn = false;
      h.accountChanged();
    }],
    ["关掉同步", () => {
      workspaceStore.set({ workspaces: [record], activeId: record.id });
      expect(setWorkspaceSyncEnabled(record, false)?.sync?.enabled).toBe(false);
    }],
  ])("%s ⇒ 不发请求、不写账本、不记失败，两边都有结论", async (_label, stop) => {
    const world = await queueBehindKeep();
    const before = disk.calls.length;
    await stop();
    world.release();
    await world.flushing;
    expect(await world.queued).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(world.calls).toEqual(["put"]); // 只有正在做的那一次上传，它做完了
    expect(await remoteText()).toBe("第一段\n别的编辑器写的");
    // 没落盘的字留在历史里（记冲突那一步自己做的）；账本、哈希缓存、笔记都没再写过。
    const written = disk.calls.slice(before).filter((call) => /^(write|move|remove)/.test(call));
    expect(written.filter((call) => !call.includes(":.opennote/history/"))).toEqual([]);
    expect(syncHistory().filter((item) => item.kind !== "synced")).toEqual([]);
  });

  it("重新打开同一个笔记本 ⇒ 新会话照常同步，排着的那一轮没推的由它推", async () => {
    const world = await queueBehindKeep();
    await closeWorkspaceSync();
    world.release();
    await world.flushing;
    await world.queued;
    expect(await provider.read(idForPath("b.md"))).toBeNull();
    await openWorkspaceSync(record, h.backend as never);
    await vi.waitFor(async () => expect(await provider.read(idForPath("b.md"))).not.toBeNull());
    await vi.waitFor(() => expect(syncUiStore.get().status?.phase).toBe("idle"));
    expect(new TextDecoder().decode((await provider.read(idForPath("b.md")))!.bytes)).toBe("等着推的另一篇");
    expect(syncHistory().filter((item) => item.kind !== "synced")).toEqual([]);
  });
});
