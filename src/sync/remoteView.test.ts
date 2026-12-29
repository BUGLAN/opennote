/**
 * 账本里的远端视图：旧账本怎么迁移过来，以及中途断掉、单条失败、落盘落在一半时，
 * 视图、基线、游标不错位。
 *
 * 走生产接线（`attachWorkspaceSync` + 磁盘上的 `sync.json`），磁盘和远端在内存里。
 */
import { describe, expect, it } from "vitest";
import { idForPath, pathFromLegacyId } from "../../shared/paths";
import { sha256HexForTests as sha256Hex } from "./crypto";
import { createMemoryCursorStore } from "./cursor";
import { enc, memoryDisk, openApp, type Disk } from "./memoryDevice.test-helper";
import { createMemoryProvider } from "./providers/memory";
import { SyncProviderError, type SyncProvider } from "./provider-types";
import { SYNC_LEDGER_VERSION, SYNC_META_FILE, readSyncLedger, writeSyncLedger, type SyncLedger } from "./state";

type Call = "tree" | "changes" | "read" | "put" | "delete";

/** 一个云端，数得出每种请求发了几次；`fail` 让某次请求失败。变更里带路径和内容标识（真服务端就是这样）。 */
function cloud() {
  const memory = createMemoryProvider();
  const calls: Record<Call, number> = { tree: 0, changes: 0, read: 0, put: 0, delete: 0 };
  const state: { fail?: ((call: Call, path: string | null) => boolean) | undefined } = {};
  const step = (call: Call, did?: string): void => {
    calls[call] += 1;
    if (state.fail?.(call, did === undefined ? null : pathFromLegacyId(did)) === true) throw new SyncProviderError("network", `断网（${call}）`, null);
  };
  const provider: SyncProvider = {
    ...memory,
    tree: async (options) => {
      step("tree");
      return memory.tree(options);
    },
    changes: async (options) => {
      step("changes");
      const page = await memory.changes(options);
      const hashes = memory.snapshot();
      return { ...page, changes: page.changes.map((change) => ({ ...change, path: pathFromLegacyId(change.did), ...(hashes[change.did] === undefined ? {} : { hash: hashes[change.did]! }) })) };
    },
    read: async (did) => {
      step("read", did);
      return memory.read(did);
    },
    put: async (input) => {
      step("put", input.did);
      return memory.put(input);
    },
    delete: async (input) => {
      step("delete", input.did);
      return memory.delete(input);
    },
  };
  const reset = (): void => void Object.assign(calls, { tree: 0, changes: 0, read: 0, put: 0, delete: 0 });
  return {
    memory,
    provider,
    calls,
    state,
    reset,
    edit: (path: string, text: string) => memory.seed(idForPath(path), sha256Hex(enc(text)), enc(text)),
    remove: (path: string) => memory.delete({ did: idForPath(path), baseHash: null }),
    files: () => Object.fromEntries(Object.entries(memory.snapshot()).map(([did, hash]) => [pathFromLegacyId(did), hash])),
  };
}

const id = (text: string): string => sha256Hex(enc(text));
const notes = (disk: Disk): Record<string, string> =>
  Object.fromEntries([...disk.files].filter(([path]) => !path.startsWith(".opennote")).map(([path, bytes]) => [path, sha256Hex(bytes)]));
const saved = (disk: Disk): SyncLedger => JSON.parse(new TextDecoder().decode(disk.files.get(SYNC_META_FILE)!)) as SyncLedger;

/** 盘上的账本改成 1 号版本的样子（没有远端视图），其余一个字不动。 */
function downgrade(disk: Disk, change: (ledger: SyncLedger) => void = () => undefined): void {
  const ledger = saved(disk);
  ledger.version = 1;
  delete ledger.remoteView;
  change(ledger);
  disk.files.set(SYNC_META_FILE, enc(JSON.stringify(ledger)));
}

/** 已经同步好的一台设备：账本在盘上，游标在站点存储里。`open()` = 重开一次应用。 */
async function synced(contents: Record<string, string>) {
  const remote = cloud();
  const disk = memoryDisk();
  const cursorStore = createMemoryCursorStore();
  for (const [path, text] of Object.entries(contents)) remote.edit(path, text);
  const open = async (onProgress?: () => void) => {
    const app = await openApp(disk, remote.provider, { cursorStore, ...(onProgress === undefined ? {} : { onProgress }) });
    const persist = () => writeSyncLedger(disk.backend, app.ledger);
    return {
      ...app,
      persist,
      /** 一轮；成功了就写盘（与 `appSync.ts` 同一套顺序）。失败返回 `null`。 */
      sync: async () => {
        remote.reset();
        const { result } = await app.sync();
        if (result !== null) await persist();
        return result;
      },
    };
  };
  const app = await open();
  await app.sync();
  expect(notes(disk)).toEqual(remote.files());
  return { remote, disk, open, app };
}

const quiet = { pushed: 0, pulled: 0, deleted: 0, remoteDeleted: 0, conflicts: [], pushConflicts: [], blockedDeletes: 0, failures: [] };

describe("旧账本（1 号版本，没有远端视图）", () => {
  it("★ 首轮列一次整棵树：不重推、不重拉、不删、没有假冲突；之后恢复增量", async () => {
    const { remote, disk, open } = await synced({ "a.md": "甲", "b.md": "乙", "c.md": "丙" });
    downgrade(disk);
    const app = await open();
    expect(app.ledger.remoteView).toBeUndefined();
    expect(await app.sync()).toMatchObject(quiet);
    expect(remote.calls).toEqual({ tree: 1, changes: 0, read: 0, put: 0, delete: 0 });
    expect(saved(disk).version).toBe(SYNC_LEDGER_VERSION);
    expect(Object.keys(saved(disk).remoteView!).sort()).toEqual(["a.md", "b.md", "c.md"]);

    expect(await (await open()).sync()).toMatchObject(quiet);
    expect(remote.calls).toEqual({ tree: 0, changes: 1, read: 0, put: 0, delete: 0 });
  });

  it("★ 升级前两边各有没同步的改动 ⇒ 各走各的，同一篇两边都改才算冲突", async () => {
    const { remote, disk, open } = await synced({ "本机改.md": "1", "远端改.md": "1", "本机删.md": "1", "远端删.md": "1", "都改.md": "1", "不动.md": "1" });
    downgrade(disk);
    disk.files.set("本机改.md", enc("2"));
    disk.files.set("都改.md", enc("本机"));
    disk.files.delete("本机删.md");
    remote.edit("远端改.md", "3");
    remote.edit("都改.md", "远端");
    await remote.remove("远端删.md");

    expect(await (await open()).sync()).toMatchObject({
      pushedPaths: ["本机改.md"],
      pulledPaths: ["远端改.md"],
      remoteDeletedPaths: ["本机删.md"],
      deletedPaths: ["远端删.md"],
      conflicts: [{ path: "都改.md", kind: "both-modified", localId: id("本机"), remoteId: id("远端") }],
      pushConflicts: [],
    });
    expect(notes(disk)).toEqual({ "本机改.md": id("2"), "远端改.md": id("3"), "都改.md": id("本机"), "不动.md": id("1") });
    expect(remote.files()).toEqual({ "本机改.md": id("2"), "远端改.md": id("3"), "都改.md": id("远端"), "不动.md": id("1") });
  });

  it("★ 账本里带着的东西一样不丢", async () => {
    const { disk } = await synced({ "a.md": "甲", "b.md": "乙" });
    downgrade(disk, (ledger) => {
      ledger.files["a.md"]!.pendingConflict = { kind: "both-modified", localId: "l", remoteId: "r", at: 5 };
      ledger.pendingPushes = { "n.md": { base: null, hashes: ["h"] } };
      ledger.pendingPulls = { "docs/c.md": { base: null, hash: "h", diskPath: "Docs/c.md" } };
      ledger.pendingDeletions = [{ side: "pull", path: "b.md" }, { side: "push", path: "x.md", decision: "restore" }];
      ledger.diskPaths = { "docs/b.md": "Docs/b.md" };
    });
    const old = saved(disk);
    expect(old.cursorVersion).toBeDefined();
    expect(await readSyncLedger(disk.backend)).toEqual({ ...old, version: SYNC_LEDGER_VERSION });
  });

  it("★ 升级时正挂着冲突、没确认的推送、等确认的删除 ⇒ 首轮之后都还在原来的状态", async () => {
    const contents = Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`n${index}.md`, `第 ${index} 篇`]));
    const { remote, disk, open, app } = await synced({ ...contents, "冲突.md": "1", "推过.md": "1" });
    // 挂起 25 篇的删除、一条冲突。
    for (const path of Object.keys(contents)) await remote.remove(path);
    disk.files.set("冲突.md", enc("本机"));
    remote.edit("冲突.md", "远端");
    expect(await app.sync()).toMatchObject({ blockedDeletes: 25, conflicts: [{ path: "冲突.md" }] });
    // 推送其实成功了，只是没等到确认。
    downgrade(disk, (ledger) => (ledger.pendingPushes = { "推过.md": { base: id("1"), hashes: [id("2")] } }));
    remote.edit("推过.md", "2");
    disk.files.set("推过.md", enc("2 又改"));

    const next = await open();
    expect(await next.sync()).toMatchObject({ blockedDeletes: 25, deleted: 0, conflicts: [{ path: "冲突.md" }], pushConflicts: [], pushedPaths: ["推过.md"] });
    expect(next.ledger.pendingDeletions).toHaveLength(25);
    expect(Object.keys(notes(disk))).toHaveLength(27);
    expect(remote.files()).toEqual({ "冲突.md": id("远端"), "推过.md": id("2 又改") });
  });

  it("更新的版本不认识 ⇒ 仍按没有账本处理；视图形状不对 ⇒ 只丢视图，基线还在", async () => {
    const { remote, disk, open } = await synced({ "a.md": "甲" });
    const good = saved(disk);
    const write = (value: unknown): void => void disk.files.set(SYNC_META_FILE, enc(JSON.stringify(value)));
    write({ ...good, version: SYNC_LEDGER_VERSION + 1 });
    expect(await readSyncLedger(disk.backend)).toBeNull();
    for (const remoteView of [[], { "a.md": null }, { "a.md": { hash: 1, rev: null } }, { "../x.md": { hash: "h", rev: null } }]) {
      write({ ...good, remoteView });
      const read = await readSyncLedger(disk.backend);
      expect(read?.files).toEqual(good.files);
      expect(read?.remoteView).toBeUndefined();
    }
    expect(await (await open()).sync()).toMatchObject(quiet);
    expect(remote.calls.tree).toBe(1);
  });

  it("认不出的 did：没有这个字段、形状不对都照常读账本，只当成不知道", async () => {
    const { disk } = await synced({ "a.md": "甲" });
    const good = saved(disk);
    const read = async (extra: object) => {
      disk.files.set(SYNC_META_FILE, enc(JSON.stringify({ ...good, ...extra })));
      return readSyncLedger(disk.backend);
    };
    expect(await read({})).toEqual(good);
    expect(await read({ unknownDids: { "h:x": "1" } })).toEqual({ ...good, unknownDids: { "h:x": "1" } });
    for (const unknownDids of [null, "h:x", ["h:x"], { "h:x": 1 }]) expect(await read({ unknownDids })).toEqual(good);
  });
});

describe("视图、基线、游标不错位", () => {
  it("取变更失败 ⇒ 这一轮改列整棵树；树也列不出 ⇒ 账本一个字不动，恢复后照常增量", async () => {
    const { remote, app } = await synced({ "a.md": "1" });
    remote.edit("a.md", "2");
    remote.state.fail = (call) => call === "changes";
    expect(await app.sync()).toMatchObject({ pulledPaths: ["a.md"] });
    expect(remote.calls.tree).toBe(1);

    remote.edit("a.md", "3");
    const before = structuredClone(app.ledger);
    remote.state.fail = (call) => call === "changes" || call === "tree";
    expect(await app.sync()).toBeNull();
    expect(app.ledger).toEqual(before);

    remote.state.fail = undefined;
    expect(await app.sync()).toMatchObject({ pulledPaths: ["a.md"] });
    expect(remote.calls.tree).toBe(0);
  });

  it("单条没写进本机 ⇒ 游标不动、视图记着远端那一版，下一轮不列树就补上", async () => {
    const { remote, disk, app } = await synced({ "a.md": "1", "b.md": "1" });
    remote.edit("a.md", "2");
    remote.edit("b.md", "2");
    const write = app.session.deps.writeLocal;
    app.session.deps.writeLocal = async (path, ...rest) => {
      if (path === "a.md") throw new Error("EACCES");
      return write(path, ...rest);
    };
    expect(await app.sync()).toMatchObject({ pulledPaths: ["b.md"], checkpoint: null, failures: [{ path: "a.md", stage: "pull" }] });
    expect(app.ledger.remoteView!["a.md"]?.hash).toBe(id("2"));
    expect(app.ledger.files["a.md"]?.remoteHash).toBe(id("1"));

    app.session.deps.writeLocal = write;
    expect(await app.sync()).toMatchObject({ pulledPaths: ["a.md"], failures: [] });
    expect(remote.calls.tree).toBe(0);
    expect(notes(disk)).toEqual(remote.files());
  });

  it("树没列全 ⇒ 不存这份残缺的视图、不删本机的；下一轮重新列", async () => {
    const { remote, disk, app } = await synced({ "a.md": "1", "b.md": "1" });
    delete app.ledger.remoteView;
    const real = remote.provider.tree;
    // 服务端每页只给第一条、锚点也不前进。
    remote.provider.tree = async (options) => {
      const page = await real(options);
      return { cursor: page.cursor, truncated: true, entries: page.entries.slice(0, 1) };
    };
    const broken = await app.sync();
    expect(broken).toMatchObject({ treeTruncated: true, deleted: 0 });
    expect(broken?.suspendedDeletes).toHaveLength(1);
    expect(app.ledger.remoteView).toBeUndefined();
    expect(Object.keys(notes(disk))).toHaveLength(2);

    remote.provider.tree = real;
    expect(await app.sync()).toMatchObject({ treeTruncated: false, ...quiet });
    expect(remote.calls.tree).toBe(1);
    expect(Object.keys(app.ledger.remoteView!)).toHaveLength(2);
  });

  it("裁决、推送撞 409 之后，视图跟着远端刚告诉我们的那一版走", async () => {
    const { remote, disk, app } = await synced({ "a.md": "1" });
    disk.files.set("a.md", enc("本机"));
    // 变更里还没有它（刚好在问完之后写进去）：推送时才撞上。
    const { changes } = remote.provider;
    remote.provider.changes = async (options) => {
      const page = await changes(options);
      remote.edit("a.md", "远端");
      return page;
    };
    expect((await app.sync())?.pushConflicts).toMatchObject([{ path: "a.md", remoteId: id("远端") }]);
    expect(app.ledger.remoteView!["a.md"]?.hash).toBe(id("远端"));
    expect(app.ledger.files["a.md"]?.remoteHash).toBe(id("1"));
    remote.provider.changes = changes;
    expect(await app.sync()).toMatchObject({ pushed: 0, conflicts: [{ path: "a.md" }] });
  });

  /*
   * 随机地改两边、随机在某个请求上断网、随机在一轮中途落盘，然后从**盘上那份**重开应用。
   * 本机和远端改的是不同的文件，所以无论断在哪里：最后两边一致、没有冲突、一篇不多删，
   * 而且从头到尾不用再列一次树 —— 视图一旦和基线或游标错位，这几条里必有一条不成立。
   *
   * 断过一轮之后，远端先不动、等补上再接着改：文件写进了磁盘、账本还没落盘就退出，紧接着远端又改了同一篇，
   * 本机那份看起来就像用户改过的，会列成冲突（一直如此，与视图无关，见 #123）。
   */
  it.each([1, 2, 3, 4, 5, 6])("★ 随机中断 + 中途落盘后重开（种子 %i）", async (seed) => {
    let state = seed * 7919;
    const random = (limit: number): number => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return Math.floor((state / 2147483648) * limit);
    };
    const names = (side: string): string[] => Array.from({ length: 6 }, (_, index) => `${side}${index}.md`);
    const { remote, disk, open } = await synced(Object.fromEntries([...names("本"), ...names("远")].map((path) => [path, `${path} 0`])));
    let trees = 0;
    let interrupted = false;
    for (let round = 1; round <= 25; round += 1) {
      for (const path of names("本")) {
        if (random(4) !== 0) continue;
        if (random(4) === 0) disk.files.delete(path);
        else disk.files.set(path, enc(`${path} ${round}`));
      }
      for (const path of interrupted ? [] : names("远")) {
        if (random(4) !== 0) continue;
        if (random(4) === 0) await remote.remove(path);
        else remote.edit(path, `${path} ${round}`);
      }
      const saves: Promise<void>[] = [];
      const app = await open(() => {
        if (random(2) === 0) saves.push(app.persist());
      });
      let countdown = interrupted ? 0 : 1 + random(8);
      // 只断「读写单篇」和「问变更之前」：问变更时断网会改走全树，那是另一条用例。
      remote.state.fail = (call) => call !== "changes" && call !== "tree" && --countdown === 0;
      const result = await app.sync();
      trees += remote.calls.tree;
      await Promise.all(saves);
      interrupted = result === null;
      if (result !== null) expect([...result.conflicts, ...result.pushConflicts]).toEqual([]);
    }
    remote.state.fail = undefined;
    const last = await open();
    expect(await last.sync()).toMatchObject({ conflicts: [], pushConflicts: [], failures: [] });
    trees += remote.calls.tree;
    expect(notes(disk)).toEqual(remote.files());
    expect(trees).toBe(0);
    expect(await last.sync()).toMatchObject(quiet);
    expect(Object.fromEntries(Object.entries(last.ledger.remoteView!).map(([path, entry]) => [path, entry.hash]))).toEqual(remote.files());
  });
});
