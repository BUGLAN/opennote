/**
 * 「推送成功但没记下来」的用例：响应丢了、推到一半切走、账本没落盘就关窗。
 *
 * 走生产接线 `attachWorkspaceSync`（真引擎、真会话、真账本读写），只把磁盘和远端换成内存。
 */
import { describe, expect, it } from "vitest";
import { idForPath } from "../../shared/paths";
import type { FileSystemBackend } from "../fs/types";
import { attachWorkspaceSync, type AttachWorkspaceSyncOptions } from "./attach";
import { sha256HexForTests as sha256Hex } from "./crypto";
import { createMemoryCursorStore } from "./cursor";
import { clearPendingPush, isOwnPendingPush, notePendingPush } from "./pendingPush";
import { SyncProviderError, type SyncProvider } from "./provider-types";
import { createMemoryProvider, type MemoryProvider } from "./providers/memory";
import { SYNC_META_FILE, createSyncLedger, readSyncLedger } from "./state";

const NOTEBOOK = "11111111-2222-4333-8444-555555555555";
const BASE = "https://notes.example.com";
const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

function memoryDisk(): { files: Map<string, Uint8Array>; backend: FileSystemBackend } {
  const files = new Map<string, Uint8Array>();
  const read = (path: string): Uint8Array => {
    const bytes = files.get(path);
    if (bytes === undefined) throw new Error(`没有 ${path}`);
    return bytes;
  };
  const backend = {
    kind: "node",
    label: "内存",
    canWrite: true,
    list: async (dir: string) =>
      dir === "" ? [...files].filter(([path]) => !path.includes("/")).map(([name, bytes]) => ({ name, kind: "file" as const, size: bytes.byteLength, mtimeMs: 0 })) : [],
    readText: async (path: string) => new TextDecoder().decode(read(path)),
    readBytes: async (path: string) => read(path),
    writeText: async (path: string, text: string) => void files.set(path, enc(text)),
    writeBytes: async (path: string, bytes: Uint8Array) => void files.set(path, bytes),
    mkdir: async () => undefined,
    remove: async (path: string) => void files.delete(path),
    exists: async (path: string) => files.has(path),
    stat: async () => null,
  } as unknown as FileSystemBackend;
  return { files, backend };
}

type Disk = ReturnType<typeof memoryDisk>;

/** 打开一次应用：账本从盘上读（没有就新建），游标沿用这台设备的。 */
async function openApp(disk: Disk, provider: SyncProvider, extra: Partial<AttachWorkspaceSyncOptions> = {}) {
  const ledger = (await readSyncLedger(disk.backend)) ?? createSyncLedger({ baseUrl: BASE, notebookId: NOTEBOOK, cryptoMode: "none", protocolVersion: 2 });
  const attached = await attachWorkspaceSync({
    record: { id: "w", name: "笔记", kind: "node", location: "/x", addedAt: 0, lastOpenedAt: 0, sync: { enabled: true, baseUrl: BASE, notebookId: NOTEBOOK, cryptoMode: "none", accountRef: "a" } },
    backend: disk.backend,
    ledger,
    authToken: "ons_x",
    provider: provider as never,
    realtime: false,
    ...extra,
  });
  if (!attached.ok) throw new Error(attached.message);
  const sync = async () => {
    const result = await attached.session.syncNow();
    return { result, conflicts: result === null ? null : [...result.conflicts, ...result.pushConflicts], status: attached.session.status() };
  };
  return { ledger, sync };
}

/** 写进去了、但响应没回来。 */
function losingResponses(provider: MemoryProvider): SyncProvider & { lose: boolean; puts: (string | null)[] } {
  const puts: (string | null)[] = [];
  const wrapped = {
    ...provider,
    lose: false,
    puts,
    put: async (input: Parameters<SyncProvider["put"]>[0]) => {
      puts.push(input.baseHash);
      const result = await provider.put(input);
      if (wrapped.lose) throw new SyncProviderError("network", "socket hang up");
      return result;
    },
    delete: async (input: Parameters<SyncProvider["delete"]>[0]) => provider.delete(input),
  };
  return wrapped;
}

const remoteHash = (provider: MemoryProvider, path: string): string | undefined => provider.snapshot()[idForPath(path)];

describe("推送成功但没等到确认", () => {
  for (const withCursor of [true, false]) {
    it(`响应丢了、接着改：不和自己冲突，新内容到达远端（${withCursor ? "增量" : "全树"}）`, async () => {
      const disk = memoryDisk();
      const memory = createMemoryProvider();
      const provider = losingResponses(memory);
      const app = await openApp(disk, provider, withCursor ? { cursorStore: createMemoryCursorStore() } : {});
      disk.files.set("a.md", enc("1"));
      await app.sync();

      disk.files.set("a.md", enc("1 2"));
      provider.lose = true;
      expect((await app.sync()).status.phase).toBe("offline");
      provider.lose = false;

      disk.files.set("a.md", enc("1 2 3"));
      expect((await app.sync()).conflicts).toEqual([]);
      expect(remoteHash(memory, "a.md")).toBe(sha256Hex(enc("1 2 3")));
      expect(app.ledger.pendingPushes).toBeUndefined();
    });
  }

  it("第一次推的新文件响应丢了、接着改：同样不冲突", async () => {
    const disk = memoryDisk();
    const memory = createMemoryProvider();
    const provider = losingResponses(memory);
    const app = await openApp(disk, provider);
    disk.files.set("a.md", enc("1"));
    provider.lose = true;
    await app.sync();
    provider.lose = false;
    disk.files.set("a.md", enc("1 2"));
    expect((await app.sync()).conflicts).toEqual([]);
    expect(remoteHash(memory, "a.md")).toBe(sha256Hex(enc("1 2")));
  });

  it("账本停在发请求之前就关窗，重开后接着改：不冲突", async () => {
    const disk = memoryDisk();
    const memory = createMemoryProvider();
    const cursorStore = createMemoryCursorStore();
    const first = await openApp(disk, memory, { cursorStore });
    disk.files.set("a.md", enc("1"));
    await first.sync();
    disk.files.set("a.md", enc("2"));
    // 这一轮的收尾没有落盘（`onSynced` 没接）：盘上只有推送之前写下的那一份。
    await first.sync();
    expect((await readSyncLedger(disk.backend))?.pendingPushes?.["a.md"]?.hashes).toEqual([sha256Hex(enc("2"))]);

    disk.files.set("a.md", enc("2 3"));
    const reopened = await openApp(disk, memory, { cursorStore });
    expect((await reopened.sync()).conflicts).toEqual([]);
    expect(remoteHash(memory, "a.md")).toBe(sha256Hex(enc("2 3")));
  });

  it("响应丢了之后把文件删了：远端也删掉，不报「本地删了、远端改过」", async () => {
    const disk = memoryDisk();
    const memory = createMemoryProvider();
    const provider = losingResponses(memory);
    const app = await openApp(disk, provider);
    disk.files.set("a.md", enc("1"));
    await app.sync();
    disk.files.set("a.md", enc("2"));
    provider.lose = true;
    await app.sync();
    provider.lose = false;
    disk.files.delete("a.md");
    expect((await app.sync()).conflicts).toEqual([]);
    expect(memory.tombstones()).toEqual([idForPath("a.md")]);
  });

  it("★ 别人真的改过：仍然报冲突，对方那一版原样留在远端", async () => {
    const disk = memoryDisk();
    const memory = createMemoryProvider();
    const provider = losingResponses(memory);
    const app = await openApp(disk, provider);
    disk.files.set("a.md", enc("1"));
    await app.sync();
    disk.files.set("a.md", enc("2"));
    provider.lose = true;
    await app.sync();
    provider.lose = false;
    const theirs = enc("别人写的");
    memory.seed(idForPath("a.md"), sha256Hex(theirs), theirs);
    disk.files.set("a.md", enc("2 3"));
    expect((await app.sync()).conflicts).toMatchObject([{ path: "a.md", kind: "both-modified" }]);
    expect(remoteHash(memory, "a.md")).toBe(sha256Hex(theirs));
  });
});

describe("推送之前先落盘", () => {
  it("请求发出时，盘上的账本已经记着这一版", async () => {
    const disk = memoryDisk();
    const memory = createMemoryProvider();
    const onDisk: unknown[] = [];
    const provider = {
      ...memory,
      put: async (input: Parameters<SyncProvider["put"]>[0]) => {
        onDisk.push((await readSyncLedger(disk.backend))?.pendingPushes);
        return memory.put(input);
      },
    };
    const app = await openApp(disk, provider);
    disk.files.set("a.md", enc("1"));
    await app.sync();
    expect(onDisk).toEqual([{ "a.md": { base: null, hashes: [sha256Hex(enc("1"))] } }]);
  });

  it("账本写不进去：一个字节都不推，并把原因报出来", async () => {
    const disk = memoryDisk();
    const memory = createMemoryProvider();
    const failing = { ...disk.backend, writeText: async (path: string, text: string) => {
      if (path === SYNC_META_FILE) throw new Error("ENOSPC");
      await disk.backend.writeText(path, text);
    } } as FileSystemBackend;
    const app = await openApp({ ...disk, backend: failing }, memory);
    disk.files.set("a.md", enc("1"));
    expect((await app.sync()).status).toMatchObject({ phase: "error", error: "ENOSPC" });
    expect(memory.snapshot()).toEqual({});
  });

  it("什么都不用推时不写账本", async () => {
    const disk = memoryDisk();
    let persisted = 0;
    const app = await openApp(disk, createMemoryProvider(), { persistLedger: async () => void (persisted += 1) });
    await app.sync();
    expect(persisted).toBe(0);
  });
});

describe("逐文件进度传到 attach 的 onProgress（账本心跳的挂点）", () => {
  it("每完成一个文件回调一次", async () => {
    const disk = memoryDisk();
    for (let i = 0; i < 5; i += 1) disk.files.set(`n${i}.md`, enc(String(i)));
    const seen: number[] = [];
    const app = await openApp(disk, createMemoryProvider(), { onProgress: (progress) => seen.push(progress.done) });
    await app.sync();
    expect(seen).toEqual([0, 1, 2, 3, 4, 5]);
  });
});

describe("记录和 CAS 依据绑在一起", () => {
  it("依据前移之后，远端再出现同样的内容不算自己的", () => {
    const ledger = createSyncLedger({ baseUrl: BASE, notebookId: NOTEBOOK, cryptoMode: "none", protocolVersion: 2 });
    const entry = { bid: 1, localHash: "h1", remoteHash: "h1", rev: null, imported: true, syncedAt: 0 };
    ledger.files["a.md"] = entry;
    notePendingPush(ledger, "a.md", "h2");
    expect(isOwnPendingPush(ledger, "a.md", "h2")).toBe(true);
    entry.remoteHash = "h9";
    expect(isOwnPendingPush(ledger, "a.md", "h2")).toBe(false);
    // 换了依据再记，旧的随之作废。
    notePendingPush(ledger, "a.md", "h3");
    expect(ledger.pendingPushes?.["a.md"]).toEqual({ base: "h9", hashes: ["h3"] });
    clearPendingPush(ledger, "a.md");
    expect(ledger.pendingPushes).toBeUndefined();
  });
});
