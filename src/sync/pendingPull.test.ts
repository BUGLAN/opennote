/**
 * 「拉下来写进了磁盘，但账本没记下来就退出」的用例。
 *
 * 走生产接线 `attachWorkspaceSync`（真引擎、真会话、真账本读写、真加密），磁盘和远端在内存里。
 * 「退出」= 丢掉内存里的账本，从磁盘上的那一份重开。
 */
import { describe, expect, it } from "vitest";
import { idForPath } from "../../shared/paths";
import { deriveNotebookKey } from "./accountKey";
import type { AttachWorkspaceSyncOptions } from "./attach";
import { PULL_SINGLE_BYTES } from "./batching";
import { derivePathMapKey, sha256HexForTests as sha256Hex } from "./crypto";
import { createMemoryCursorStore } from "./cursor";
import { BASE, enc, memoryDisk, NOTEBOOK, openApp, type Disk } from "./memoryDevice.test-helper";
import { clearPendingPull, notePendingPull } from "./pendingPull";
import { createMemoryProvider } from "./providers/memory";
import type { ProviderReadResult, SyncProvider } from "./provider-types";
import { planRound } from "./roundPlan";
import { SYNC_META_FILE, createSyncLedger, readSyncLedger, writeSyncLedger, type SyncLedger, type SyncLedgerFile } from "./state";

type Mode = "none" | "user-key";
const ENC_ROOT = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const text = (disk: Disk, path: string): string | null => (disk.files.has(path) ? new TextDecoder().decode(disk.files.get(path)) : null);

function optionsFor(mode: Mode): Partial<AttachWorkspaceSyncOptions> {
  if (mode === "none") return {};
  return {
    record: { id: "w", name: "笔记", kind: "node", location: "/x", addedAt: 0, lastOpenedAt: 0, sync: { enabled: true, baseUrl: BASE, notebookId: NOTEBOOK, cryptoMode: mode, accountRef: "a" } },
    notebookKeyForNotebook: () => deriveNotebookKey(ENC_ROOT, NOTEBOOK),
    pathMapKey: derivePathMapKey(ENC_ROOT),
  };
}

/** 一台设备。`sync` 只跑一轮、不收尾落盘；`save` = 收尾落盘；`reopen` = 退出再打开。 */
function device(provider: SyncProvider, mode: Mode, disk: Disk = memoryDisk(), extra: Partial<AttachWorkspaceSyncOptions> = {}) {
  const cursorStore = createMemoryCursorStore();
  const open = () => openApp(disk, provider, { ...optionsFor(mode), cursorStore, ...extra });
  let app: Awaited<ReturnType<typeof open>> | null = null;
  const current = async () => (app ??= await open());
  return {
    disk,
    write: (path: string, value: string) => void disk.files.set(path, enc(value)),
    read: (path: string) => text(disk, path),
    ledger: async () => (await current()).ledger,
    sync: async () => (await current()).sync(),
    save: async () => writeSyncLedger(disk.backend, (await current()).ledger),
    reopen: () => void (app = null),
  };
}

/** 另一台设备：改完就推上去，每次都要成功。 */
function otherDevice(provider: SyncProvider, mode: Mode) {
  const other = device(provider, mode);
  const push = async (): Promise<void> => {
    const { result, conflicts } = await other.sync();
    expect(result?.failures).toEqual([]);
    expect(conflicts).toEqual([]);
    await other.save();
  };
  return {
    read: other.read,
    pull: push,
    edit: async (path: string, value: string) => {
      await push();
      other.write(path, value);
      await push();
    },
    remove: async (path: string) => {
      await push();
      other.disk.files.delete(path);
      await push();
    },
  };
}

/** 停在第一次写 `path` 的前一刻：返回那时磁盘上的样子（应用在这里退出）。 */
function diskBeforeWriting(disk: Disk, path: string): () => Disk {
  let frozen: Map<string, Uint8Array> | null = null;
  const writeBytes = disk.backend.writeBytes.bind(disk.backend);
  disk.backend.writeBytes = async (target, bytes) => {
    if (target === path) frozen ??= new Map(disk.files);
    await writeBytes(target, bytes);
  };
  return () => {
    if (frozen === null) throw new Error(`没有写过 ${path}`);
    const copy = memoryDisk();
    for (const [name, bytes] of frozen) copy.files.set(name, bytes);
    return copy;
  };
}

/** 云端支持批量取。 */
function withBatches(memory: SyncProvider): SyncProvider {
  return {
    ...memory,
    readMany: async (dids: string[]) => {
      const out = new Map<string, ProviderReadResult>();
      for (const did of dids) {
        const read = await memory.read(did);
        if (read !== null) out.set(did, read);
      }
      return out;
    },
  };
}

for (const mode of ["none", "user-key"] as const) {
  describe(`拉取写盘之后、账本落盘之前退出（${mode === "none" ? "明文" : "端到端加密"}）`, () => {
    /** 两台设备都有 a.md = 1，账本都在盘上。 */
    async function pair() {
      const memory = createMemoryProvider({ cryptoMode: mode });
      const other = otherDevice(memory, mode);
      const mine = device(memory, mode);
      await other.edit("a.md", "1");
      await mine.sync();
      await mine.save();
      expect(mine.read("a.md")).toBe("1");
      return { memory, other, mine };
    }

    it("★ 远端再改同一篇：没有冲突，本机变成最新", async () => {
      const { other, mine } = await pair();
      await other.edit("a.md", "2");
      await mine.sync();
      expect(mine.read("a.md")).toBe("2");
      mine.reopen();
      await other.edit("a.md", "3");
      expect((await mine.sync()).conflicts).toEqual([]);
      expect(mine.read("a.md")).toBe("3");
      expect((await mine.ledger()).pendingPulls).toBeUndefined();
    });

    it("★ 本机真的改过：仍然列为冲突，两份都在", async () => {
      const { other, mine } = await pair();
      await other.edit("a.md", "2");
      await mine.sync();
      mine.reopen();
      mine.write("a.md", "本机写的");
      await other.edit("a.md", "3");
      expect((await mine.sync()).conflicts).toMatchObject([{ path: "a.md", kind: "both-modified" }]);
      expect(mine.read("a.md")).toBe("本机写的");
      await other.pull();
      expect(other.read("a.md")).toBe("3");
    });

    it("★ 记下之后、写盘之前退出：盘上还是旧版，重开后拉到最新，不推旧内容", async () => {
      const { memory, other, mine } = await pair();
      const frozen = diskBeforeWriting(mine.disk, "a.md");
      await other.edit("a.md", "2");
      await mine.sync();
      const reopened = device(memory, mode, frozen());
      expect(reopened.read("a.md")).toBe("1");
      expect(Object.keys((await readSyncLedger(reopened.disk.backend))?.pendingPulls ?? {})).toEqual(["a.md"]);
      await other.edit("a.md", "3");
      const { result, conflicts } = await reopened.sync();
      expect(conflicts).toEqual([]);
      expect(result?.pushedPaths).toEqual([]);
      expect(reopened.read("a.md")).toBe("3");
      expect((await reopened.ledger()).pendingPulls).toBeUndefined();
    });

    it("★ 本机原来没有这个文件：写没写下去都不冲突", async () => {
      const { memory, other, mine } = await pair();
      const frozen = diskBeforeWriting(mine.disk, "新.md");
      await other.edit("新.md", "2");
      await mine.sync();
      const early = device(memory, mode, frozen());
      expect(early.read("新.md")).toBeNull();
      mine.reopen();
      await other.edit("新.md", "3");
      for (const one of [mine, early]) {
        const { result, conflicts } = await one.sync();
        expect(conflicts).toEqual([]);
        expect(result?.pushedPaths).toEqual([]);
        expect(one.read("新.md")).toBe("3");
      }
    });

    it("★ 远端又改回原来那一版：本机跟着变回去，不把刚拉下来的推上去", async () => {
      const { other, mine } = await pair();
      await other.edit("a.md", "2");
      await mine.sync();
      mine.reopen();
      await other.edit("a.md", "1");
      const { result, conflicts } = await mine.sync();
      expect(conflicts).toEqual([]);
      expect(result?.pushedPaths).toEqual([]);
      expect(mine.read("a.md")).toBe("1");
    });

    it("远端随后删了它：本机跟着删，不报「远端删了、本机改过」", async () => {
      const { other, mine } = await pair();
      await other.edit("a.md", "2");
      await mine.sync();
      mine.reopen();
      await other.remove("a.md");
      expect((await mine.sync()).conflicts).toEqual([]);
      expect(mine.read("a.md")).toBeNull();
    });

    it("★ 单独取的大文件同样不冲突", async () => {
      const memory = withBatches(createMemoryProvider({ cryptoMode: mode }));
      const other = otherDevice(memory, mode);
      const mine = device(memory, mode);
      const big = (tag: string): string => tag + "字".repeat(PULL_SINGLE_BYTES);
      await other.edit("大.md", big("1"));
      await other.edit("小.md", "1");
      await mine.sync();
      expect(mine.read("大.md")).toBe(big("1"));
      mine.reopen();
      await other.edit("大.md", big("2"));
      expect((await mine.sync()).conflicts).toEqual([]);
      expect(mine.read("大.md")).toBe(big("2"));
    });
  });
}

/** 一个直接往里塞内容的云端 + 一台设备；`log` 按先后记下账本写盘和笔记写盘。 */
function seeded(contents: Record<string, string>, batches = true) {
  const memory = createMemoryProvider();
  const edit = (path: string, value: string): void => memory.seed(idForPath(path), sha256Hex(enc(value)), enc(value));
  for (const [path, value] of Object.entries(contents)) edit(path, value);
  const disk = memoryDisk();
  const log: string[] = [];
  const { writeText, writeBytes } = disk.backend;
  disk.backend.writeText = async (path, value) => {
    if (path === SYNC_META_FILE) log.push("账本");
    await writeText(path, value);
  };
  disk.backend.writeBytes = async (path, bytes) => {
    log.push(path);
    await writeBytes(path, bytes);
  };
  const provider: SyncProvider = batches ? withBatches(memory) : memory;
  return { memory, provider, edit, disk, log, mine: device(provider, "none", disk) };
}

describe("落盘的次数和先后", () => {
  it("★ 首次拉取几百篇（分批的、单独取的都有）：账本只在写第一篇之前落一次盘", async () => {
    const contents = Object.fromEntries(Array.from({ length: 300 }, (_, index) => [`n${index}.md`, `第 ${index} 篇`]));
    const { mine, log } = seeded({ ...contents, "大1.bin": "a".repeat(PULL_SINGLE_BYTES + 1), "大2.bin": "b".repeat(PULL_SINGLE_BYTES + 1) });
    expect((await mine.sync()).result?.pulled).toBe(302);
    expect(log.filter((item) => item === "账本")).toHaveLength(1);
    expect(log[0]).toBe("账本");
    expect(log).toHaveLength(303);
  });

  it("没有要拉的：不写账本", async () => {
    const { mine, log } = seeded({ "a.md": "1" });
    await mine.sync();
    log.length = 0;
    await mine.sync();
    expect(log).toEqual([]);
  });

  for (const batches of [true, false]) {
    it(`★ 取到的比列树时又新了（${batches ? "批量" : "逐条"}）：改记真正写下去的那一版，再落一次盘`, async () => {
      const { memory, provider, edit, disk, log } = seeded({ "a.md": "1", "b.md": "1" }, batches);
      let moved = false;
      const racing: SyncProvider = {
        ...provider,
        tree: async (options) => {
          const tree = await memory.tree(options);
          if (!moved) edit("a.md", "2");
          moved = true;
          return tree;
        },
      };
      const mine = device(racing, "none", disk);
      await mine.sync();
      expect(mine.read("a.md")).toBe("2");
      expect(log.filter((item) => item === "账本")).toHaveLength(2);
      mine.reopen();
      edit("a.md", "3");
      expect((await mine.sync()).conflicts).toEqual([]);
      expect(mine.read("a.md")).toBe("3");
    });
  }

  it("账本写不进去：一篇都不写，并把原因报出来", async () => {
    const { disk, mine } = seeded({ "a.md": "1" });
    disk.backend.writeText = async () => {
      throw new Error("ENOSPC");
    };
    expect((await mine.sync()).status).toMatchObject({ phase: "error", error: "ENOSPC" });
    expect(mine.read("a.md")).toBeNull();
  });
});

describe("记录不会留下来", () => {
  it("★ 写成、写不进去、判成冲突、远端没有了：做完一轮都清掉", async () => {
    const { memory, disk, provider } = seeded({ "成.md": "1", "写不进.md": "1", "又改了.md": "1", "没了.md": "1" });
    const { writeBytes } = disk.backend;
    disk.backend.writeBytes = async (path, bytes) => {
      if (path === "写不进.md") throw new Error("EACCES");
      await writeBytes(path, bytes);
    };
    const racing: SyncProvider = {
      ...provider,
      readMany: async (dids) => {
        // 下载途中：远端删了一篇，用户在本机新建了一篇同名的。
        await memory.delete({ did: idForPath("没了.md"), baseHash: null });
        disk.files.set("又改了.md", enc("本机写的"));
        return provider.readMany!(dids);
      },
    };
    const mine = device(racing, "none", disk);
    const { result, conflicts } = await mine.sync();
    expect(result?.pulledPaths).toEqual(["成.md"]);
    expect(result?.failures).toMatchObject([{ path: "写不进.md", stage: "pull" }]);
    expect(conflicts).toMatchObject([{ path: "又改了.md" }]);
    expect((await mine.ledger()).pendingPulls).toBeUndefined();
    expect(Object.keys((await readSyncLedger(disk.backend))!.pendingPulls!)).toHaveLength(4);
  });

  it("拉到一半断网：没轮到的留到下一轮开头结掉", async () => {
    const { memory, disk } = seeded({ "a.md": "1", "b.md": "1" });
    const mine = device({ ...memory, read: async (did) => {
      if (did === idForPath("b.md")) memory.setOffline(true);
      return memory.read(did);
    } }, "none", disk);
    expect((await mine.sync()).status.phase).toBe("offline");
    expect(Object.keys((await mine.ledger()).pendingPulls!)).toContain("b.md");
    memory.setOffline(false);
    await memory.delete({ did: idForPath("b.md"), baseHash: null });
    expect((await mine.sync()).conflicts).toEqual([]);
    expect((await mine.ledger()).pendingPulls).toBeUndefined();
  });
});

describe("开头结掉上次留下的记录", () => {
  const file = (hash: string): SyncLedgerFile => ({ bid: 1, localHash: hash, remoteHash: hash, rev: null, imported: true, syncedAt: 0 });
  const ledgerOf = (extra: Partial<SyncLedger>): SyncLedger => ({ ...createSyncLedger({ baseUrl: BASE, notebookId: NOTEBOOK, cryptoMode: "none", protocolVersion: 2 }), nextBid: 9, ...extra });
  const plan = (ledger: SyncLedger, local: Record<string, string>, remote: Record<string, string>, scan: { unreadable?: string; failed?: string } = {}) => {
    const result = planRound({
      ledger,
      scan: {
        files: Object.entries(local).map(([path, hash]) => ({ path, hash, bytes: 1 })),
        unreadable: scan.unreadable === undefined ? [] : [{ path: scan.unreadable, message: "EACCES" }],
        failed: scan.failed === undefined ? [] : [{ path: scan.failed, stage: "read", message: "EACCES", retryable: true }],
      },
      remote: { view: Object.fromEntries(Object.entries(remote).map(([path, hash]) => [path, { hash, rev: null }])), truncated: false, unknown: {} },
      ignored: (path) => path.startsWith("忽略/"),
      now: 7,
      canFollowRenames: false,
    });
    if (result.step !== "run") throw new Error("这里不该先改名");
    return result;
  };

  it("★ 基线前移之后作废：用户自己改回同样的内容，仍算本机改过", () => {
    const ledger = ledgerOf({ files: { "a.md": file("1") } });
    notePendingPull(ledger, "a.md", "2");
    ledger.files["a.md"] = file("5");
    const pushed = plan(ledger, { "a.md": "2" }, { "a.md": "5" });
    expect(pushed.push.map((item) => item.file.path)).toEqual(["a.md"]);
    expect(pushed.ledger.pendingPulls).toBeUndefined();
    expect(plan(ledger, { "a.md": "2" }, { "a.md": "6" }).compare).toMatchObject([{ path: "a.md", kind: "both-modified" }]);
  });

  it("认成基线之后，远端视图仍是这一轮刚取的那一版", () => {
    const ledger = ledgerOf({ files: { "a.md": file("1") } });
    notePendingPull(ledger, "a.md", "2");
    const result = plan(ledger, { "a.md": "2" }, { "a.md": "3" });
    expect(result.download).toEqual([{ path: "a.md", sha: "3" }]);
    expect(result.ledger.files["a.md"]).toMatchObject({ bid: 1, localHash: "2", remoteHash: "2" });
    expect(result.ledger.remoteView).toEqual({ "a.md": { hash: "3", rev: null } });
  });

  it("以前没确认的推送依着旧基线：拉取先认账，推送的记录随之作废", () => {
    const ledger = ledgerOf({ files: { "a.md": file("1") }, pendingPushes: { "a.md": { base: "1", hashes: ["p"] } } });
    notePendingPull(ledger, "a.md", "2");
    const result = plan(ledger, { "a.md": "2" }, { "a.md": "p" });
    expect(result.push).toEqual([]);
    expect(result.download).toEqual([{ path: "a.md", sha: "p" }]);
    expect(result.ledger.pendingPushes).toBeUndefined();
  });

  it("读不出来、没扫全、被忽略 ⇒ 说不准，留到下一轮", () => {
    const ledger = ledgerOf({ files: { "a.md": file("1") } });
    for (const path of ["a.md", "锁着/b.md", "忽略/c.md"]) notePendingPull(ledger, path, "2");
    const waiting = plan(ledger, {}, {}, { failed: "a.md", unreadable: "锁着" });
    expect(Object.keys(waiting.ledger.pendingPulls!)).toEqual(["a.md", "锁着/b.md", "忽略/c.md"]);
    expect(Object.keys(plan(ledger, { "a.md": "1" }, { "a.md": "1" }).ledger.pendingPulls!)).toEqual(["忽略/c.md"]);
  });

  it("新文件写进了大小写不同的已有目录：按磁盘上的真名认出来，不报碰撞", () => {
    const ledger = ledgerOf({ files: { "Docs/old.md": file("o") } });
    notePendingPull(ledger, "docs/new.md", "2", "Docs/new.md");
    const result = plan(ledger, { "Docs/old.md": "o", "Docs/new.md": "2" }, { "Docs/old.md": "o", "docs/new.md": "3" });
    expect(result.collisions).toEqual([]);
    expect(result.push).toEqual([]);
    expect(result.download).toEqual([{ path: "docs/new.md", sha: "3" }]);
    expect(result.ledger.diskPaths).toEqual({ "docs/new.md": "Docs/new.md" });
  });

  it("盘上的记录形状不对 ⇒ 只丢那几条；清掉最后一条时整个字段去掉", async () => {
    const disk = memoryDisk();
    const good = { base: null, hash: "h" };
    await writeSyncLedger(disk.backend, ledgerOf({ pendingPulls: { "a.md": good, "b.md": { base: 1, hash: "h" }, "c.md": null, "d.md": { base: null } } as never }));
    const ledger = (await readSyncLedger(disk.backend))!;
    expect(ledger.pendingPulls).toEqual({ "a.md": good });
    clearPendingPull(ledger, "a.md");
    expect(ledger).not.toHaveProperty("pendingPulls");
  });
});
