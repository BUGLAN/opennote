/**
 * 只改大小写的改名：两台设备、**真磁盘**、生产用的文件适配层。
 *
 * 为什么一定要真磁盘：macOS / Windows 上 `Readme.md` 与 `README.md` 是同一个文件，
 * 「写新名 → 删旧名」会把刚写的那一份删掉，「写进旧写法的目录」会让新名落回旧名 ——
 * 这些都只在真文件系统上看得见。用例在大小写敏感的磁盘上（Linux CI）同样要通过。
 */
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "@noble/hashes/sha2.js";
import { afterEach, describe, expect, it } from "vitest";
import { idForPath, pathFromLegacyId } from "../../shared/paths";
import type { FileSystemBackend } from "../fs/types";
import { onWorkspaceWrite } from "../fs/writeLog";
import { observeWrites } from "../fs/writeObserver";
import { toHex } from "./accountKey";
import { createBackendSyncFiles } from "./backendFiles";
import { findCaseRenames, foldersToAlign } from "./caseRename";
import { syncOnceIncremental, type SyncOnceResult } from "./engine";
import { createHashCache } from "./hashCache";
import { createIgnoreRules } from "./ignore";
import { createMemoryProvider, type MemoryProvider } from "./providers/memory";
import { createSyncLedger, readSyncLedger, writeSyncLedger, type SyncLedgerFile } from "./state";
import { createWorkspaceEngineDeps } from "./workspaceFiles";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

/** 与桌面端主进程同一套语义：`move` 的目标已存在就拒绝（大小写不敏感的磁盘上包括它自己）。 */
function diskBackend(root: string): FileSystemBackend {
  const full = (path: string): string => join(root, path);
  const exists = (path: string): Promise<boolean> => fs.stat(full(path)).then(() => true, () => false);
  const parent = async (path: string): Promise<void> => void (await fs.mkdir(join(full(path), ".."), { recursive: true }));
  return {
    kind: "node",
    label: "真磁盘",
    canWrite: true,
    list: async (path) =>
      Promise.all(
        (await fs.readdir(full(path), { withFileTypes: true })).map(async (entry) => {
          const stat = await fs.stat(join(full(path), entry.name));
          return { name: entry.name, kind: entry.isDirectory() ? ("directory" as const) : ("file" as const), size: stat.size, mtimeMs: stat.mtimeMs };
        }),
      ),
    readText: (path) => fs.readFile(full(path), "utf8"),
    readBytes: async (path) => new Uint8Array(await fs.readFile(full(path))),
    writeText: async (path, text) => {
      await parent(path);
      await fs.writeFile(full(path), text);
    },
    writeBytes: async (path, data) => {
      await parent(path);
      await fs.writeFile(full(path), data as Uint8Array);
    },
    mkdir: async (path) => void (await fs.mkdir(full(path), { recursive: true })),
    remove: (path, options) => fs.rm(full(path), { recursive: options?.recursive ?? false, force: true }),
    move: async (from, to) => {
      if (await exists(to)) throw new Error(`目标路径已存在：${to}`);
      await parent(to);
      await fs.rename(full(from), full(to));
    },
    exists,
    stat: (path) => fs.stat(full(path)).then((stat) => ({ size: stat.size, mtimeMs: stat.mtimeMs }), () => null),
  };
}

/** `changes` 带上路径和内容标识（真服务端就是这样）⇒ 增量轮走「只比对变了的那几条」。 */
function detailedChanges(provider: MemoryProvider): MemoryProvider {
  return {
    ...provider,
    async changes(options) {
      const result = await provider.changes(options);
      const hashes = provider.snapshot();
      return {
        ...result,
        changes: result.changes.map((change) => ({
          ...change,
          path: pathFromLegacyId(change.did),
          ...(hashes[change.did] === undefined ? {} : { hash: hashes[change.did]! }),
        })),
      };
    },
  };
}

async function device(provider: MemoryProvider) {
  const root = await fs.mkdtemp(join(tmpdir(), "opennote-case-"));
  roots.push(root);
  const ledger = createSyncLedger({ baseUrl: "https://notes.example.com", notebookId: "nb", cryptoMode: "none", protocolVersion: 1 });
  const disk = diskBackend(root);
  const deps = createWorkspaceEngineDeps({
    backend: createBackendSyncFiles({ backend: disk }),
    rules: createIgnoreRules(""),
    cryptoMode: "none",
    notebookId: "nb",
    hashCache: createHashCache("none"),
    knownPaths: async (localPaths) => [...new Set([...localPaths, ...Object.keys(ledger.files)])],
  });
  let since: string | null = null;
  return {
    ledger,
    disk,
    write: async (path: string, text: string) => {
      await fs.mkdir(join(root, path, ".."), { recursive: true });
      await fs.writeFile(join(root, path), text);
    },
    read: (path: string) => fs.readFile(join(root, path), "utf8"),
    rename: async (from: string, to: string) => {
      await fs.rename(join(root, from), join(root, "tmp-case"));
      await fs.rename(join(root, "tmp-case"), join(root, to));
    },
    /** 应用重启：账本写盘再读回来（内存里的引用保持同一个对象）。 */
    restart: async () => {
      await writeSyncLedger(diskBackend(root), ledger);
      const loaded = (await readSyncLedger(diskBackend(root)))!;
      for (const key of Object.keys(ledger)) delete (ledger as unknown as Record<string, unknown>)[key];
      Object.assign(ledger, loaded);
    },
    /** 磁盘上的真名（逐级按目录列表）。 */
    files: async (): Promise<string[]> =>
      (await fs.readdir(root, { withFileTypes: true, recursive: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
        .filter((path) => !path.startsWith(".opennote"))
        .sort(),
    sync: async (): Promise<SyncOnceResult> => {
      const result = await syncOnceIncremental({ provider, ledger, deps, since });
      since = result.checkpoint;
      return result;
    },
  };
}

async function pair() {
  const memory = createMemoryProvider();
  const provider = detailedChanges(memory);
  return {
    memory,
    A: await device(provider),
    B: await device(provider),
    remotePaths: () => Object.keys(memory.snapshot()).map(pathFromLegacyId).sort(),
  };
}

const quiet = (result: SyncOnceResult): number => result.pushed + result.pulled + result.deleted + result.remoteDeleted;

describe("只改大小写的改名要能同步", () => {
  it("★ Readme.md → README.md：两端只剩新名，不报冲突，之后的编辑两个方向都能到", async () => {
    const { A, B, remotePaths } = await pair();
    await A.write("Readme.md", "v1");
    await A.sync();
    await B.sync();

    await A.rename("Readme.md", "README.md");
    const pushed = await A.sync();
    expect(pushed.conflicts).toEqual([]);
    expect(pushed.remoteDeletedPaths).toEqual(["Readme.md"]);
    expect(pushed.pushedPaths).toEqual(["README.md"]);
    expect(remotePaths()).toEqual(["README.md"]);

    const pulled = await B.sync();
    expect(pulled.conflicts).toEqual([]);
    // 界面要靠这两条把旧名去掉、把新名加上。
    expect([...pulled.appliedPaths].sort()).toEqual(["README.md", "Readme.md"]);
    expect(await B.files()).toEqual(["README.md"]);
    expect(Object.keys(B.ledger.files)).toEqual(["README.md"]);

    await A.write("README.md", "v2 甲");
    await A.sync();
    await B.sync();
    expect(await B.read("README.md")).toBe("v2 甲");
    await B.write("README.md", "v3 乙");
    await B.sync();
    await A.sync();
    expect(await A.read("README.md")).toBe("v3 乙");
    expect(quiet(await A.sync()) + quiet(await B.sync())).toBe(0);
  });

  it("★ 改名的同时改了内容：另一台拿到新名和新内容", async () => {
    const { A, B } = await pair();
    await A.write("Readme.md", "v1");
    await A.sync();
    await B.sync();
    await A.rename("Readme.md", "README.md");
    await A.write("README.md", "改名后的新内容");
    await A.sync();
    const result = await B.sync();
    expect(result.conflicts).toEqual([]);
    expect(await B.files()).toEqual(["README.md"]);
    expect(await B.read("README.md")).toBe("改名后的新内容");
  });

  it("改过去又改回来（远端留着同名墓碑）也收敛", async () => {
    const { A, B } = await pair();
    await A.write("Readme.md", "v1");
    await A.sync();
    await B.sync();
    for (const [from, to] of [["Readme.md", "README.md"], ["README.md", "Readme.md"]] as const) {
      await A.rename(from, to);
      await A.sync();
      expect((await B.sync()).conflicts).toEqual([]);
      expect(await B.files()).toEqual([to]);
    }
  });

  it("★ 另一台先看到「旧名删了」、下一轮才看到新名 ⇒ 收敛，文件还在", async () => {
    const { memory, A, B } = await pair();
    await A.write("Readme.md", "v1");
    await A.sync();
    await B.sync();
    const hash = memory.snapshot()[idForPath("Readme.md")]!;

    await memory.delete({ did: idForPath("Readme.md"), baseHash: hash });
    await B.sync();
    await memory.put({ did: idForPath("README.md"), bytes: new TextEncoder().encode("v1"), hash, baseHash: null });
    await B.sync();

    expect(await B.files()).toEqual(["README.md"]);
    expect(await B.read("README.md")).toBe("v1");
    expect(quiet(await B.sync())).toBe(0);
  });

  it("★ 反过来，先看到新名、下一轮才看到「旧名删了」⇒ 同样收敛，文件没有被删掉", async () => {
    const { memory, A, B } = await pair();
    await A.write("Readme.md", "v1");
    await A.sync();
    await B.sync();
    const hash = memory.snapshot()[idForPath("Readme.md")]!;

    await memory.put({ did: idForPath("README.md"), bytes: new TextEncoder().encode("v1"), hash, baseHash: null });
    // 这一刻远端确实有两个名字，分不清是不是两个文件：先隔离，一个字节都不动。
    expect((await B.sync()).conflicts.map((item) => item.path)).toEqual(["README.md", "Readme.md"]);
    expect(await B.files()).toEqual(["Readme.md"]);

    await memory.delete({ did: idForPath("Readme.md"), baseHash: hash });
    expect((await B.sync()).conflicts).toEqual([]);
    expect(await B.files()).toEqual(["README.md"]);
    expect(await B.read("README.md")).toBe("v1");
    expect(quiet(await B.sync())).toBe(0);
  });

  it("另一台有没推上去的修改：跟着改名，修改也推上去", async () => {
    const { A, B } = await pair();
    await A.write("Readme.md", "v1");
    await A.sync();
    await B.sync();
    await A.rename("Readme.md", "README.md");
    await A.sync();
    await B.write("Readme.md", "乙离线写的");
    expect((await B.sync()).conflicts).toEqual([]);
    await A.sync();
    expect(await A.files()).toEqual(["README.md"]);
    expect(await A.read("README.md")).toBe("乙离线写的");
  });

  it("改名那一边和另一边都改了内容 ⇒ 按「两边都改」列在新名上，两份都在", async () => {
    const { memory, A, B } = await pair();
    await A.write("Readme.md", "v1");
    await A.sync();
    await B.sync();
    await A.rename("Readme.md", "README.md");
    await A.write("README.md", "甲改的");
    await A.sync();
    await B.write("Readme.md", "乙改的");
    const result = await B.sync();
    expect(result.conflicts.map(({ path, kind }) => ({ path, kind }))).toEqual([{ path: "README.md", kind: "both-modified" }]);
    expect(await B.read("README.md")).toBe("乙改的");
    const remote = await memory.read(idForPath("README.md"));
    expect(new TextDecoder().decode(remote!.bytes)).toBe("甲改的");
  });

  it("★ 推送途中旧名又被别的设备改了 ⇒ 两个名字都留着并列出来，谁也不覆盖谁", async () => {
    const { memory, A, B, remotePaths } = await pair();
    await A.write("Readme.md", "v1");
    await A.sync();
    await B.sync();
    await B.write("Readme.md", "乙改的");
    await B.sync();
    await A.rename("Readme.md", "README.md");
    for (let round = 0; round < 2; round += 1) {
      const result = await A.sync();
      expect(result.conflicts.map((item) => item.path)).toEqual(["README.md", "Readme.md"]);
      expect(result.pushed).toBe(0);
    }
    expect(remotePaths()).toEqual(["Readme.md"]);
    expect(new TextDecoder().decode((await memory.read(idForPath("Readme.md")))!.bytes)).toBe("乙改的");
    expect(await A.read("README.md")).toBe("v1");
  });

  it("★ 文件夹只改大小写：整个目录收敛，多于删除保护的阈值也不拦", async () => {
    const { A, B, remotePaths } = await pair();
    const names = Array.from({ length: 30 }, (_, index) => `${index}.md`);
    for (const name of names) await A.write(`docs/sub/${name}`, name);
    await A.sync();
    await B.sync();
    await A.rename("docs", "Docs");
    const wanted = names.map((name) => `Docs/sub/${name}`).sort();

    const pushed = await A.sync();
    expect(pushed.conflicts).toEqual([]);
    expect(pushed.blockedDeletes).toBe(0);
    expect(remotePaths()).toEqual(wanted);

    const pulled = await B.sync();
    expect(pulled.conflicts).toEqual([]);
    expect(await B.files()).toEqual(wanted);
    expect(quiet(await A.sync()) + quiet(await B.sync())).toBe(0);
  });

  it("★ 文件夹改名分几次到达、旧目录已经空了 ⇒ 新文件落在新写法里，不会把改名又推回去", async () => {
    const { memory, A, B, remotePaths } = await pair();
    await A.write("docs/a.md", "a");
    await A.write("docs/b.md", "b");
    await A.sync();
    await B.sync();
    const before = memory.snapshot();
    for (const name of ["a", "b"]) await memory.delete({ did: idForPath(`docs/${name}.md`), baseHash: before[idForPath(`docs/${name}.md`)]! });
    await B.sync();
    for (const name of ["a", "b"]) {
      const hash = before[idForPath(`docs/${name}.md`)]!;
      await memory.put({ did: idForPath(`Docs/${name}.md`), bytes: new TextEncoder().encode(name), hash, baseHash: null });
      await B.sync();
    }
    expect(await B.files()).toEqual(["Docs/a.md", "Docs/b.md"]);
    expect(quiet(await B.sync())).toBe(0);
    expect(remotePaths()).toEqual(["Docs/a.md", "Docs/b.md"]);
  });

  /** 甲把 docs 改成 Docs 的途中，第 `name` 篇轮到了：删旧名、推新名（内容可能也改了）。 */
  async function moveOne(memory: MemoryProvider, name: string, text: string): Promise<void> {
    await memory.delete({ did: idForPath(`docs/${name}`), baseHash: memory.snapshot()[idForPath(`docs/${name}`)]! });
    const bytes = new TextEncoder().encode(text);
    await memory.put({ did: idForPath(`Docs/${name}`), bytes, hash: toHex(sha256(bytes)), baseHash: null });
  }

  it("★ 文件夹改名途中来同步：被目录带走的文件不抢着推，后面到的修改不成冲突", async () => {
    const { memory, A, B, remotePaths } = await pair();
    for (const name of ["a.md", "b.md", "c.md"]) await A.write(`docs/${name}`, name);
    await A.sync();
    await B.sync();

    await moveOne(memory, "a.md", "a.md");
    const midway = await B.sync();
    expect(midway.conflicts).toEqual([]);
    expect([...midway.pushedPaths!, ...midway.remoteDeletedPaths!]).toEqual([]);
    expect(remotePaths()).toEqual(["Docs/a.md", "docs/b.md", "docs/c.md"]);
    // 重启一次（账本从磁盘读回来）也还认得，再跑几轮都不推。
    await B.restart();
    expect(quiet(await B.sync()) + quiet(await B.sync())).toBe(0);
    // 途中在乙这边改了还没轮到的那一篇：照常推到它现在的远端名字上。
    await B.write((await B.files()).find((path) => path.toLowerCase() === "docs/c.md")!, "乙改的 c");
    expect((await B.sync()).pushedPaths).toEqual(["docs/c.md"]);

    await moveOne(memory, "b.md", "甲改名时也改了内容");
    await moveOne(memory, "c.md", "乙改的 c");
    expect((await B.sync()).conflicts).toEqual([]);
    expect(await B.read("Docs/b.md")).toBe("甲改名时也改了内容");
    expect((await B.files()).map((path) => path.split("/")[1])).toEqual(["a.md", "b.md", "c.md"]);
    expect(remotePaths()).toEqual(["Docs/a.md", "Docs/b.md", "Docs/c.md"]);
    expect(await B.files()).toEqual(remotePaths());
    expect(quiet(await B.sync())).toBe(0);
    expect(B.ledger.diskPaths).toBeUndefined();
  });

  it("★ 新文件落进还没轮到改名的旧目录：不把改名推回去", async () => {
    const { memory, A, B, remotePaths } = await pair();
    for (const name of ["a.md", "b.md"]) await A.write(`docs/${name}`, name);
    await A.sync();
    await B.sync();
    const bytes = new TextEncoder().encode("a.md");
    await memory.delete({ did: idForPath("docs/a.md"), baseHash: memory.snapshot()[idForPath("docs/a.md")]! });
    await B.sync();
    await memory.put({ did: idForPath("Docs/a.md"), bytes, hash: toHex(sha256(bytes)), baseHash: null });
    await B.sync();
    expect(quiet(await B.sync())).toBe(0);
    expect(remotePaths()).toEqual(["Docs/a.md", "docs/b.md"]);
    await moveOne(memory, "b.md", "b.md");
    await B.sync();
    expect(await B.files()).toEqual(["Docs/a.md", "Docs/b.md"]);
    expect(quiet(await B.sync())).toBe(0);
    expect(remotePaths()).toEqual(["Docs/a.md", "Docs/b.md"]);
  });

  it("两台设备各自把同一篇改成同一个新名 ⇒ 基线跟过去，一边的修改照常同步", async () => {
    const { A, B } = await pair();
    await A.write("Readme.md", "v1");
    await A.sync();
    await B.sync();
    await A.rename("Readme.md", "README.md");
    await A.write("README.md", "甲改的");
    await A.sync();
    await B.rename("Readme.md", "README.md");
    expect((await B.sync()).conflicts).toEqual([]);
    expect(await B.read("README.md")).toBe("甲改的");
  });

  it("文件夹改名时另一台在里面新建了一篇：跟着进新目录，两端一致", async () => {
    const { A, B } = await pair();
    await A.write("docs/a.md", "a");
    await A.sync();
    await B.sync();
    await A.rename("docs", "Docs");
    await A.sync();
    await B.write("docs/new.md", "乙新建");
    for (let round = 0; round < 2; round += 1) {
      await B.sync();
      await A.sync();
    }
    expect((await A.files()).map((path) => path.toLowerCase())).toEqual(["docs/a.md", "docs/new.md"]);
    expect(await A.files()).toEqual(await B.files());
    expect(quiet(await A.sync()) + quiet(await B.sync())).toBe(0);
  });
});

describe("跟着改名时的落盘", () => {
  it("不发写入通知（否则改一次名就又触发一轮同步）", async () => {
    const root = await fs.mkdtemp(join(tmpdir(), "opennote-case-"));
    roots.push(root);
    const backend = observeWrites(diskBackend(root));
    await backend.writeText("docs/Readme.md", "v1");
    const written: string[] = [];
    const off = onWorkspaceWrite((write) => written.push(...write.paths));
    await createBackendSyncFiles({ backend }).renameCase!("docs/Readme.md", "Docs/README.md");
    off();
    expect(written).toEqual([]);
    const names = async (dir: string): Promise<string[]> => (await backend.list(dir)).map((entry) => entry.name);
    expect(await names("")).toContain("Docs");
    expect(await names("Docs")).toEqual(["README.md"]);
    expect(await backend.readText("Docs/README.md")).toBe("v1");
  });
});

describe("改名改不成时只影响它自己", () => {
  it("本机改名失败 ⇒ 列出原因、其它文件照常；下一轮补上，不报冲突也不推回去", async () => {
    const { A, B, remotePaths } = await pair();
    await A.write("Readme.md", "v1");
    await A.write("其它.md", "1");
    await A.sync();
    await B.sync();
    await A.rename("Readme.md", "README.md");
    await A.write("其它.md", "2");
    await A.sync();

    const move = B.disk.move;
    B.disk.move = async () => {
      throw new Error("EPERM: 文件被占用");
    };
    const failed = await B.sync();
    expect(failed.failures?.map(({ path, stage, message }) => ({ path, stage, message }))).toEqual([
      { path: "README.md", stage: "pull", message: "EPERM: 文件被占用" },
    ]);
    expect(failed.conflicts).toEqual([]);
    expect(await B.read("其它.md")).toBe("2");
    expect(await B.files()).toEqual(["Readme.md", "其它.md"]);

    B.disk.move = move;
    const retried = await B.sync();
    expect(retried.failures).toEqual([]);
    expect(await B.files()).toEqual(["README.md", "其它.md"]);
    expect(remotePaths()).toEqual(["README.md", "其它.md"]);
    expect(quiet(await B.sync())).toBe(0);
  });

  it("空目录改不成新写法 ⇒ 里面的文件先不写，下一轮补上", async () => {
    const { memory, A, B, remotePaths } = await pair();
    await A.write("docs/a.md", "a");
    await A.sync();
    await B.sync();
    const hash = memory.snapshot()[idForPath("docs/a.md")]!;
    await memory.delete({ did: idForPath("docs/a.md"), baseHash: hash });
    await B.sync();
    await memory.put({ did: idForPath("Docs/a.md"), bytes: new TextEncoder().encode("a"), hash, baseHash: null });
    const { move } = B.disk;
    B.disk.move = async () => {
      throw new Error("EPERM");
    };
    await B.sync();
    B.disk.move = move;
    await B.sync();
    expect(await B.files()).toEqual(["Docs/a.md"]);
    expect(quiet(await B.sync())).toBe(0);
    expect(remotePaths()).toEqual(["Docs/a.md"]);
  });
});

describe("★ 两个真不同的文件仍报大小写碰撞", () => {
  it("两台设备各自新建 readme.md / README.md ⇒ 列出两条，两份内容都不动", async () => {
    const { memory, A, B } = await pair();
    await A.write("README.md", "甲的");
    await A.sync();
    await B.write("readme.md", "乙的");
    for (let round = 0; round < 3; round += 1) {
      const result = await B.sync();
      expect(result.conflicts.map(({ path, kind }) => ({ path, kind }))).toEqual([
        { path: "README.md", kind: "case-fold-collision" },
        { path: "readme.md", kind: "case-fold-collision" },
      ]);
    }
    expect(await B.read("readme.md")).toBe("乙的");
    expect(new TextDecoder().decode((await memory.read(idForPath("README.md")))!.bytes)).toBe("甲的");
    expect(memory.tombstones()).toEqual([]);
  });

  it("碰撞记下的远端标识在「远端没变」的那几轮里不丢", async () => {
    const { A, B } = await pair();
    await A.write("README.md", "甲的");
    await A.sync();
    await B.write("readme.md", "乙的");
    const first = (await B.sync()).conflicts;
    expect((await B.sync()).conflicts).toEqual(first);
    expect(B.ledger.files["README.md"]?.pendingConflict?.remoteId).toBe(first[0]!.remoteId);
  });
});

describe("findCaseRenames（纯判定）", () => {
  const entry = (remoteHash: string | null, extra: Partial<SyncLedgerFile> = {}): SyncLedgerFile => ({
    bid: 1, localHash: remoteHash, remoteHash, rev: null, imported: true, syncedAt: 0, ...extra,
  });
  const find = (files: Record<string, SyncLedgerFile>, local: string[], remote: Record<string, string>, view: object = {}) =>
    findCaseRenames(
      { ...createSyncLedger({ baseUrl: "https://x", notebookId: "nb", cryptoMode: "none", protocolVersion: 1 }), files },
      { local: new Set(local), remote: new Map(Object.entries(remote)), remoteComplete: true, localComplete: true, ignored: () => false, ...view },
    );
  const none = { local: [], remote: [], settled: [], stale: [] };

  it("远端已经不是账本那一版 ⇒ 不算本机改名", () => {
    expect(find({ "a.md": entry("1") }, ["A.md"], { "a.md": "1" }).local).toEqual([{ from: "a.md", to: "A.md" }]);
    expect(find({ "a.md": entry("1") }, ["A.md"], { "a.md": "2" })).toEqual(none);
  });

  it("树没列全 ⇒ 什么都不推断；只记账未落地的条目 ⇒ 不碰", () => {
    expect(find({ "a.md": entry("1") }, ["a.md"], { "A.md": "1" }, { remoteComplete: false })).toEqual(none);
    expect(find({ "a.md": entry("1", { imported: false }) }, ["a.md"], { "A.md": "1" })).toEqual(none);
  });

  it("两台设备把同一篇改成两种写法 ⇒ 旧名清掉，剩下的仍是碰撞", () => {
    expect(find({ "a.md": entry("1") }, ["A.md"], { "a.MD": "1" })).toEqual({ ...none, stale: ["a.md"] });
    expect(find({ "a.md": entry("1") }, ["A.md"], { "a.MD": "1" }, { localComplete: false })).toEqual(none);
  });

  it("foldersToAlign：只挑没有同步文件的目录，由浅到深", () => {
    expect(foldersToAlign(["Docs/sub/a.md", "Docs/b.md", "根.md"], new Set(["x/1.md"]))).toEqual(["Docs", "Docs/sub"]);
    expect(foldersToAlign(["Docs/sub/a.md"], new Set(["docs/1.md"]))).toEqual(["Docs/sub"]);
  });
});
