/**
 * 同一个浏览器里两个标签页开着同一个笔记本（opennote/main#91）。
 *
 * 每个「标签页」是独立加载的一份 `library` + `appSync`；两边共用磁盘、Web Locks 和 BroadcastChannel
 * （后两样是假的），远端是内存替身。标签 1 先打开，同步锁在它手里。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRecord } from "../data/workspaces";
import { MemoryBackend } from "../lib/clip/testing/memoryBackend";
import { idForPath } from "../../shared/paths";
import { createMemoryProvider, type MemoryProvider } from "./providers/memory";
import { fakeChannels, fakeLocks } from "./tabLockTestHarness";

const h = vi.hoisted(() => ({ provider: null as unknown, disk: null as unknown, SyncProviderError: null as typeof import("./provider-types").SyncProviderError | null }));
vi.hoisted(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    get length() {
      return storage.size;
    },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  });
});
vi.mock("./account", () => ({
  createRemoteNotebook: async () => { throw new Error("用不到"); },
  currentCredentials: () => ({ server: "http://sync.test", token: "t", accountId: "x" }),
  currentEncRoot: () => null,
  devicePlatform: () => "web",
  loadAccount: async () => undefined,
  onAccountChange: () => () => undefined,
  remoteNotebooks: async () => [],
  reportSessionProblem: () => undefined,
}));
vi.mock("./attach", async (original) => {
  const real = await original<typeof import("./attach")>();
  // 替身只建一次、几个标签页共用（它自己没有状态）；错误靠 `instanceof` 认，得是它用的那一份。
  h.SyncProviderError = (await import("./provider-types")).SyncProviderError;
  return {
    ...real,
    attachWorkspaceSync: (options: Parameters<typeof real.attachWorkspaceSync>[0]) =>
      real.attachWorkspaceSync({ ...options, provider: h.provider as never, realtime: false, deviceId: "0".repeat(32) }),
  };
});
vi.mock("../data/workspaces", async (original) => ({
  ...(await original<object>()),
  activeWorkspaceRecord: () => null,
  resolveBackend: async () => h.disk,
  setActiveWorkspace: () => undefined,
}));

const NOTE = "a.md";
const DID = idForPath(NOTE);
let provider: MemoryProvider;
let disk: MemoryBackend;
let record: WorkspaceRecord;
let counter = 0;
let open: { close(): Promise<void> }[] = [];

async function openTab(locks: ReturnType<typeof fakeLocks>, channels: ReturnType<typeof fakeChannels>) {
  vi.resetModules();
  const [lib, app, tabLock, { patchUi }, { observeWrites }] = await Promise.all([
    import("../data/library"), import("./appSync"), import("./tabLock"), import("../data/ui"), import("../fs/writeObserver"),
  ]);
  tabLock.setTabLockEnvForTests({ locks, createChannel: channels });
  // 落盘只由用例显式触发，不和自动保存的定时器抢时序。
  patchUi({ autoSave: "onFocusChange" });
  const backend = observeWrites(disk);
  await lib.openWorkspace(record, { silent: true });
  await app.openWorkspaceSync(record, lib.currentBackend() ?? backend);
  const tab = {
    lib,
    app,
    text: (path = NOTE) => lib.getLibrary().notes[path]?.content,
    type: (text: string) => lib.updateNoteContent(NOTE, text),
    conflicts: () => app.syncUiStore.get().last?.conflicts ?? [],
    bar: () => app.syncStatusBarInfo(app.syncUiStore.get(), true)?.label ?? null,
    close: async () => {
      await app.closeWorkspaceSync();
      await lib.closeWorkspace();
    },
  };
  open.push(tab);
  return tab;
}
type Tab = Awaited<ReturnType<typeof openTab>>;

async function hashOf(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
/** 另一台设备改了一篇。 */
async function otherDeviceWrites(text: string, path = NOTE): Promise<void> {
  provider.seed(idForPath(path), await hashOf(text), new TextEncoder().encode(text));
}
const remoteText = async (): Promise<string | null> => {
  const read = await provider.read(DID);
  return read === null ? null : new TextDecoder().decode(read.bytes);
};
const CONFLICT = [{ path: NOTE, kind: "both-modified" }];

let one: Tab;
let two: Tab;

beforeEach(async () => {
  counter += 1;
  record = {
    id: "w", name: "w", kind: "opfs", location: `w${counter}`, addedAt: 1, lastOpenedAt: 1,
    sync: { enabled: true, baseUrl: "http://sync.test", notebookId: "11111111-2222-4333-8444-555555555555", cryptoMode: "none", accountRef: "x" },
  } as unknown as WorkspaceRecord;
  provider = createMemoryProvider();
  h.provider = provider;
  disk = new MemoryBackend();
  h.disk = disk;
  await otherDeviceWrites("第一段");
  const locks = fakeLocks();
  const channels = fakeChannels();
  one = await openTab(locks, channels);
  await vi.waitFor(() => expect(one.text()).toBe("第一段"));
  two = await openTab(locks, channels);
  await vi.waitFor(() => expect(two.app.syncUiStore.get().reason).toBe("other-tab"));
  expect(two.text()).toBe("第一段");
});
afterEach(async () => {
  for (const tab of [...open].reverse()) await tab.close();
  open = [];
});

describe("磁盘上的变化刷新到所有标签页", () => {
  it("远端改动、新增、删除：两个标签页都更新", async () => {
    await otherDeviceWrites("第一段\n另一台加的");
    await otherDeviceWrites("新的一篇", "目录/新.md");
    await one.app.manualSync();
    await vi.waitFor(() => {
      for (const tab of [one, two]) {
        expect(tab.text()).toBe("第一段\n另一台加的");
        expect(tab.text("目录/新.md")).toBe("新的一篇");
      }
    });
    await provider.delete({ did: DID, baseHash: null });
    await one.app.manualSync();
    await vi.waitFor(() => {
      for (const tab of [one, two]) expect(tab.text()).toBeUndefined();
    });
  });

  it("任一标签页保存的内容，另一个也更新", async () => {
    two.type("标签 2 写的");
    await two.lib.flushAll();
    await vi.waitFor(() => expect(one.text()).toBe("标签 2 写的"));
    one.type("标签 1 接着写");
    await one.lib.flushAll();
    await vi.waitFor(() => expect(two.text()).toBe("标签 1 接着写"));
    expect(two.conflicts()).toEqual([]);
  });

  it("一个标签页里给文件夹改名，另一个的侧栏跟着变", async () => {
    await disk.writeText("旧/b.md", "b");
    await Promise.all([one, two].map((tab) => tab.lib.rescanWorkspace()));
    await two.lib.renameFolder("旧", "新");
    await vi.waitFor(() => expect(one.text("新/b.md")).toBe("b"));
    expect(one.text("旧/b.md")).toBeUndefined();
  });
});

it("打完字没存下就关掉，期间另一台设备改了同一篇：再打开时字还在，两版记成冲突，远端没被盖掉", async () => {
  await two.close();
  await one.close();
  open = [];
  const { stashUnsavedNote } = await import("../data/unsavedNotes");
  stashUnsavedNote(record.id, { path: NOTE, text: "第一段\n没存下的话", saved: "第一段", writing: null });
  await otherDeviceWrites("第一段\n另一台加的");
  const next = await openTab(fakeLocks(), fakeChannels());
  await next.app.manualSync();
  await vi.waitFor(() => expect(next.conflicts()).toEqual(CONFLICT));
  expect(next.text()).toBe("第一段\n没存下的话");
  expect(disk.text(NOTE)).toBe("第一段\n没存下的话");
  expect(await remoteText()).toBe("第一段\n另一台加的");
});

describe("标签 2（没拿到锁）正在打字时远端改了同一篇", () => {
  beforeEach(async () => {
    two.type("第一段\n标签 2 正在打的话");
    await otherDeviceWrites("第一段\n另一台加的");
    await one.app.manualSync();
    await vi.waitFor(() => expect(two.conflicts()).toEqual(CONFLICT));
  });

  it("字不消失，两个标签页的冲突面板和状态栏都有这一篇，远端没被盖掉", async () => {
    await vi.waitFor(() => expect(two.lib.getLibrary().dirty).toEqual({}));
    expect(two.text()).toBe("第一段\n标签 2 正在打的话");
    expect(disk.text(NOTE)).toBe("第一段\n标签 2 正在打的话");
    expect(one.conflicts()).toEqual(CONFLICT);
    expect([one.bar(), two.bar()]).toEqual(["1 篇待处理", "1 篇待处理"]);
    await vi.waitFor(() => expect(one.text()).toBe("第一段\n标签 2 正在打的话"));

    two.type("第一段\n标签 2 正在打的话，继续写");
    await two.lib.flushAll();
    await one.app.manualSync();
    expect(two.text()).toBe("第一段\n标签 2 正在打的话，继续写");
    expect(await remoteText()).toBe("第一段\n另一台加的");
    expect(two.conflicts()).toEqual(CONFLICT);
  });

  it("在标签 2 里也能对比和裁决", async () => {
    expect(await two.app.previewConflict(NOTE)).toMatchObject({ local: "第一段\n标签 2 正在打的话", remote: "第一段\n另一台加的" });
    expect(await two.app.resolveConflict(NOTE, "remote")).toMatchObject({ ok: true });
    await vi.waitFor(() => {
      for (const tab of [one, two]) {
        expect(tab.text()).toBe("第一段\n另一台加的");
        expect(tab.conflicts()).toEqual([]);
      }
    });
    expect((await two.lib.listSnapshotMeta(NOTE)).map((item) => item.reason)).toContain("conflict");
  });

  it("标签 1 关掉 ⇒ 标签 2 接手同步，冲突还在，裁决照样能用", async () => {
    await one.close();
    await vi.waitFor(() => expect(two.app.syncUiStore.get().phase).toBe("attached"));
    await two.app.manualSync();
    await vi.waitFor(() => expect(two.conflicts()).toEqual(CONFLICT));
    expect(await two.app.resolveConflict(NOTE, "local")).toMatchObject({ ok: true });
    expect(await remoteText()).toBe("第一段\n标签 2 正在打的话");
  });
});

describe("持锁的标签页不再同步", () => {
  it("云端笔记本已不存在 ⇒ 标签 2 照常能保存，不会一直等着记冲突；撞上的那份进历史", async () => {
    const gone = async (): Promise<never> => { throw new h.SyncProviderError!("notebook-gone", "云端笔记本已不存在", 404); };
    provider.changes = gone;
    provider.tree = gone;
    await one.app.manualSync();
    expect(one.app.syncUiStore.get().status?.phase).toBe("notebook-gone");
    two.type("标签 2 正在打的话");
    disk.seed(NOTE, "别的程序写的");
    await two.lib.flushAll();
    expect(two.text()).toBe("别的程序写的");
    expect((await two.lib.listSnapshotMeta(NOTE)).map((item) => item.reason)).toContain("before-disk");
  });
});

describe("持锁的标签页办到一半", () => {
  it("关掉了 ⇒ 标签 2 接手后自己记，字不丢", async () => {
    // 标签 1 正在跑的一轮卡住：标签 2 的请求排在它后面，一直等不到回答。
    let release: () => void = () => undefined;
    const tree = provider.changes.bind(provider);
    await otherDeviceWrites("第一段\n另一台加的");
    await one.app.manualSync();
    await vi.waitFor(() => expect(two.text()).toBe("第一段\n另一台加的"));
    provider.changes = async (options) => {
      provider.changes = tree;
      await new Promise<void>((resolve) => (release = resolve));
      return tree(options);
    };
    const stuck = one.app.manualSync();
    two.type("标签 2 正在打的话");
    disk.seed(NOTE, "别的程序写的");
    const saving = two.lib.flushAll();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(disk.text(NOTE)).toBe("别的程序写的");

    const closing = one.close();
    release();
    await stuck;
    await closing;
    await saving;
    expect(two.text()).toBe("标签 2 正在打的话");
    expect(disk.text(NOTE)).toBe("标签 2 正在打的话");
    expect(await remoteText()).toBe("别的程序写的");
    await vi.waitFor(() => expect(two.conflicts()).toEqual(CONFLICT));
  });
});
