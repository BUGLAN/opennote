/**
 * 游标与账本的配对（`cursor.ts`「账本被还原成旧备份怎么办」）。
 *
 * 账本在笔记本目录里、游标在站点存储里：目录回滚后账本是旧的、游标是新的。
 * 这里每条都数「列了几次树」：该走全树时必须走（否则漏变更），不该走时一次都不许多。
 */
import { describe, expect, it } from "vitest";
import { attachWorkspaceSync } from "./attach";
import { createMemoryCursorStore, type CursorStore } from "./cursor";
import { createMemoryProvider } from "./providers/memory";
import { SyncProviderError, type SyncProvider } from "./provider-types";
import { SYNC_META_FILE, createSyncLedger, readSyncLedger, writeSyncLedger, type SyncLedger } from "./state";
import { idForPath, pathFromLegacyId } from "../../shared/paths";
import { baseName, parentPath } from "../fs/paths";
import type { FileSystemBackend } from "../fs/types";

const NOTEBOOK = "11111111-2222-4333-8444-555555555555";
const BASE_URL = "https://notes.example.com";

type Disk = Map<string, string>;

function diskBackend(disk: Disk): FileSystemBackend {
  const encoder = new TextEncoder();
  const text = (path: string): string => {
    const value = disk.get(path);
    if (value === undefined) throw new Error(`ENOENT ${path}`);
    return value;
  };
  const put = async (path: string, data: string | Uint8Array | Blob): Promise<void> => {
    disk.set(path, typeof data === "string" ? data : new TextDecoder().decode(data instanceof Blob ? await data.arrayBuffer() : data));
  };
  return {
    kind: "node",
    label: "内存磁盘",
    canWrite: true,
    list: async (path: string) =>
      [...disk.keys()]
        .filter((file) => parentPath(file) === path)
        .map((file) => ({ name: baseName(file), kind: "file" as const, size: disk.get(file)!.length, mtimeMs: 0 })),
    readText: async (path: string) => text(path),
    readBytes: async (path: string) => encoder.encode(text(path)),
    writeText: put,
    writeBytes: put,
    mkdir: async () => undefined,
    remove: async (path: string) => void disk.delete(path),
    exists: async (path: string) => disk.has(path),
    stat: async (path: string) => (disk.has(path) ? { size: disk.get(path)!.length, mtimeMs: 0 } : null),
  } as unknown as FileSystemBackend;
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 一个远端：别的设备往上写 `edit()`，并数列了几次树。 */
function world() {
  const memory = createMemoryProvider();
  const state = { trees: 0, onRead: undefined as ((did: string) => Promise<void>) | undefined, losePutResponse: false };
  const provider: SyncProvider = {
    ...memory,
    tree: (options) => {
      state.trees += 1;
      return memory.tree(options);
    },
    // 与真实服务端一样，变更里直接带路径和内容标识（内存 provider 只给 did）。
    changes: async (options) => {
      const page = await memory.changes(options);
      const hashes = memory.snapshot();
      return { ...page, changes: page.changes.map((change) => ({ ...change, path: pathFromLegacyId(change.did), hash: hashes[change.did] })) };
    },
    read: async (did) => {
      await state.onRead?.(did);
      return memory.read(did);
    },
    put: async (input) => {
      const result = await memory.put(input);
      if (state.losePutResponse) throw new SyncProviderError("network", "响应丢了", null);
      return result;
    },
  };
  return {
    memory,
    provider,
    state,
    edit: async (path: string, value: string) => memory.seed(idForPath(path), await sha256(value), new TextEncoder().encode(value)),
  };
}

/** 打开应用：账本从磁盘读，每轮成功后写回（与 `appSync.ts` 同一套顺序）。 */
async function open(remote: ReturnType<typeof world>, disk: Disk, cursorStore: CursorStore, options: { persist?: boolean } = {}) {
  const backend = diskBackend(disk);
  const ledger: SyncLedger =
    (await readSyncLedger(backend)) ?? createSyncLedger({ baseUrl: BASE_URL, notebookId: NOTEBOOK, cryptoMode: "none", protocolVersion: 2 });
  const attached = await attachWorkspaceSync({
    record: {
      id: "w1",
      name: "笔记",
      kind: "node",
      location: "/notes",
      addedAt: 0,
      lastOpenedAt: 0,
      sync: { enabled: true, baseUrl: BASE_URL, notebookId: NOTEBOOK, cryptoMode: "none", accountRef: "a" },
    },
    backend,
    ledger,
    authToken: `ons_${"t".repeat(43)}`,
    provider: remote.provider as never,
    cursorStore,
    realtime: false,
    deviceId: "0".repeat(32),
  });
  if (!attached.ok) throw new Error(attached.message);
  return {
    ledger,
    persist: () => writeSyncLedger(backend, ledger),
    /** 跑一轮，返回这一轮列了几次树。 */
    sync: async (): Promise<number> => {
      const before = remote.state.trees;
      const result = await attached.session.syncNow();
      if (result !== null && options.persist !== false) await writeSyncLedger(backend, ledger);
      return remote.state.trees - before;
    },
  };
}

const notes = (disk: Disk): Record<string, string> =>
  Object.fromEntries([...disk].filter(([path]) => !path.startsWith(".opennote")).sort(([a], [b]) => (a < b ? -1 : 1)));

describe("账本与游标配对", () => {
  it("★ 目录被还原成旧备份 ⇒ 走一次全树追上云端，之后恢复增量", async () => {
    const remote = world();
    const disk: Disk = new Map();
    const cursors = createMemoryCursorStore();
    await remote.edit("a.md", "1");
    const first = await open(remote, disk, cursors);
    await first.sync();
    const backup = new Map(disk);

    await remote.edit("a.md", "2");
    await remote.edit("b.md", "新");
    expect(await first.sync()).toBe(0);
    expect(notes(disk)).toEqual({ "a.md": "2", "b.md": "新" });

    const restored = new Map(backup);
    expect(await (await open(remote, restored, cursors)).sync()).toBe(1);
    expect(notes(restored)).toEqual({ "a.md": "2", "b.md": "新" });
    expect(await (await open(remote, restored, cursors)).sync()).toBe(0);

    // 追上之后再还原同一份备份：换过的版本号不能与它撞上。
    const again = new Map(backup);
    expect(await (await open(remote, again, cursors)).sync()).toBe(1);
    expect(notes(again)).toEqual({ "a.md": "2", "b.md": "新" });
  });

  it("正常重启 ⇒ 不列树，离线期间的变更照样拉到", async () => {
    const remote = world();
    const disk: Disk = new Map();
    const cursors = createMemoryCursorStore();
    await remote.edit("a.md", "1");
    await (await open(remote, disk, cursors)).sync();

    for (const value of ["2", "3"]) {
      await remote.edit("a.md", value);
      const next = await open(remote, disk, cursors);
      expect(await next.sync()).toBe(0);
      expect(await next.sync()).toBe(0);
      expect(notes(disk)).toEqual({ "a.md": value });
    }
  });

  it("★ 一轮中途账本落盘后崩溃 ⇒ 重启仍走增量，没拉完的接着拉", async () => {
    const remote = world();
    const disk: Disk = new Map();
    const cursors = createMemoryCursorStore();
    await remote.edit("a.md", "1");
    await (await open(remote, disk, cursors)).sync();

    await remote.edit("b.md", "B");
    await remote.edit("c.md", "C");
    const crashing = await open(remote, disk, cursors);
    let persisted = false;
    remote.state.onRead = async (did) => {
      if (did !== idForPath("c.md")) return;
      // 等 b.md 落地并记了账，中途落盘一次，然后这一轮断掉。
      while (crashing.ledger.files["b.md"] === undefined) await new Promise((resolve) => setTimeout(resolve, 1));
      await crashing.persist();
      persisted = true;
      throw new SyncProviderError("network", "断网", null);
    };
    await crashing.sync();
    expect(persisted).toBe(true);
    const saved = JSON.parse(disk.get(SYNC_META_FILE)!) as SyncLedger;
    expect(Object.keys(saved.files).sort()).toEqual(["a.md", "b.md"]);

    remote.state.onRead = undefined;
    expect(await (await open(remote, disk, cursors)).sync()).toBe(0);
    expect(notes(disk)).toEqual({ "a.md": "1", "b.md": "B", "c.md": "C" });
  });

  it("★ 推送前账本先落盘、响应没等到就崩溃 ⇒ 重启仍走增量，不和自己冲突", async () => {
    const remote = world();
    const disk: Disk = new Map();
    const cursors = createMemoryCursorStore();
    await remote.edit("a.md", "1");
    await (await open(remote, disk, cursors)).sync();

    disk.set("a.md", "本机改");
    remote.state.losePutResponse = true;
    await (await open(remote, disk, cursors, { persist: false })).sync();
    expect((JSON.parse(disk.get(SYNC_META_FILE)!) as SyncLedger).pendingPushes).toHaveProperty(["a.md"]);

    remote.state.losePutResponse = false;
    await remote.edit("b.md", "新");
    const next = await open(remote, disk, cursors);
    expect(await next.sync()).toBe(0);
    expect(next.ledger.files["a.md"]?.pendingConflict).toBeUndefined();
    expect(notes(disk)).toEqual({ "a.md": "本机改", "b.md": "新" });
  });

  it("游标存下了、账本没来得及落盘就崩溃 ⇒ 多走一次全树，之后恢复增量", async () => {
    const remote = world();
    const disk: Disk = new Map();
    const cursors = createMemoryCursorStore();
    await remote.edit("a.md", "1");
    await (await open(remote, disk, cursors)).sync();

    await remote.edit("a.md", "2");
    await (await open(remote, disk, cursors, { persist: false })).sync();
    expect(await (await open(remote, disk, cursors)).sync()).toBe(1);
    expect(notes(disk)).toEqual({ "a.md": "2" });
    expect(await (await open(remote, disk, cursors)).sync()).toBe(0);
  });

  it("没有版本号的旧账本 ⇒ 首轮走一次全树，之后恢复增量", async () => {
    const remote = world();
    const disk: Disk = new Map();
    const cursors = createMemoryCursorStore();
    await remote.edit("a.md", "1");
    await (await open(remote, disk, cursors)).sync();
    const old = JSON.parse(disk.get(SYNC_META_FILE)!) as SyncLedger;
    delete old.cursorVersion;
    disk.set(SYNC_META_FILE, JSON.stringify(old));

    await remote.edit("b.md", "新");
    expect(await (await open(remote, disk, cursors)).sync()).toBe(1);
    expect(notes(disk)).toEqual({ "a.md": "1", "b.md": "新" });
    expect(await (await open(remote, disk, cursors)).sync()).toBe(0);
  });
});
