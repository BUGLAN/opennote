/**
 * 切换笔记本时，旧笔记本还有一轮没跑完：它的结果只能落在**它自己**身上
 * （账本、按 notebookId 记的历史），不能出现在新笔记本的界面上。
 *
 * 只替换 `attachWorkspaceSync`：会话里的 `syncOnce` 由用例决定什么时候、以什么结果收尾，
 * 调度器（`createSyncRunner`）、绑定、账本写盘队列、历史都是真的。
 * 「真的引擎」那一组连会话和引擎也是真的，只换掉远端。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttachResult, AttachWorkspaceSyncOptions } from "./attach";
import type { SyncOnceResult } from "./engine";
import type { WorkspaceRecord } from "../data/workspaces";
import type { FileSystemBackend } from "../fs/types";
import type { LockManagerLike } from "./tabLock";
import type { SyncLedger } from "./state";

const h = vi.hoisted(() => ({
  platform: "desktop",
  signedIn: true,
  attach: null as null | ((options: unknown) => Promise<unknown>),
  applied: [] as string[][],
  problems: [] as string[],
  resolve: null as null | (() => Promise<unknown>),
}));

vi.mock("./account", () => ({
  createRemoteNotebook: async () => {
    throw new Error("用例里的笔记本都已经对上云端");
  },
  currentCredentials: () =>
    h.signedIn ? { server: "https://sync.example.test", token: "t", accountId: "acc", email: "a@example.test", deviceName: "d" } : null,
  currentEncRoot: () => null,
  devicePlatform: () => h.platform,
  loadAccount: async () => undefined,
  onAccountChange: () => () => undefined,
  remoteNotebooks: async () => [],
  reportSessionProblem: (problem: string) => h.problems.push(problem),
}));
vi.mock("./attach", () => ({ attachWorkspaceSync: (options: unknown) => h.attach!(options) }));
vi.mock("./resolution", () => ({
  previewConflict: async () => null,
  resolveConflictWithLocal: () => h.resolve!(),
  resolveConflictWithRemote: () => h.resolve!(),
}));
vi.mock("../data/library", () => ({
  applyExternalPaths: async (paths: string[]) => {
    h.applied.push(paths);
  },
  flushUnsaved: async () => undefined,
}));

import { createHandleBackend } from "../fs/handleBackend";
import { MemoryFileSystem } from "../fs/testing/memoryHandles";
import { createSyncController } from "./controller";
import { createSyncRunner } from "./runner";
import { createMemoryProvider } from "./providers/memory";
import { SyncRoundError } from "./itemFailures";
import { sha256HexForTests as sha256Hex } from "./crypto";
import { idForPath } from "../../shared/paths";
import { SyncProviderError } from "./provider-types";
import { readSyncLedger } from "./state";
import { resetSyncHistoryForTests, syncHistoryStore } from "./history";
import { setTabLockEnvForTests, syncLockKey } from "./tabLock";
import { closeWorkspaceSync, manualSync, openWorkspaceSync, resolveConflict, syncUiStore } from "./appSync";

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function roundResult(patch: Partial<SyncOnceResult> = {}): SyncOnceResult {
  return {
    pushed: 0,
    pulled: 0,
    deleted: 0,
    remoteDeleted: 0,
    conflicts: [],
    pushConflicts: [],
    unknownDids: [],
    suspendedDeletes: [],
    suspendedPushDeletes: [],
    treeTruncated: false,
    scanIncomplete: false,
    appliedPaths: [],
    checkpoint: null,
    ...patch,
  } as SyncOnceResult;
}

/** 一个开着同步的笔记本：自己的磁盘、自己的云端 id；`rounds` 是它建过的会话。 */
interface Notebook {
  record: WorkspaceRecord;
  backend: FileSystemBackend;
  sessions: { ledger: SyncLedger; persist: () => Promise<void>; round: ReturnType<typeof deferred<SyncOnceResult>> | null }[];
}

const notebooks = new Map<string, Notebook>();

function notebook(name: string): Notebook {
  const location = `/${name}`;
  const created: Notebook = {
    record: {
      id: name,
      name,
      kind: "node",
      location,
      addedAt: 1,
      lastOpenedAt: 1,
      sync: { enabled: true, baseUrl: "https://sync.example.test", notebookId: `nb-${name}`, cryptoMode: "none", accountRef: "acc" },
    } as WorkspaceRecord,
    backend: createHandleBackend(new MemoryFileSystem().root, "fsa"),
    sessions: [],
  };
  notebooks.set(location, created);
  return created;
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  await vi.waitFor(async () => {
    if (!(await check())) throw new Error("还没等到");
  });
}

/** 打开并让第一轮（启动）干净地跑完。 */
async function openIdle(target: Notebook): Promise<void> {
  const index = target.sessions.length;
  await openWorkspaceSync(target.record, target.backend);
  await until(() => target.sessions[index]?.round != null);
  target.sessions[index]!.round!.resolve(roundResult());
  await until(() => syncUiStore.get().status?.phase === "idle" && syncUiStore.get().last !== null);
}

/** 起一轮、停在半路：账本已经记下了推上去的那一篇，但还没收尾。 */
async function startRound(target: Notebook, path: string) {
  const session = target.sessions.at(-1)!;
  const before = session.round;
  void manualSync();
  await until(() => session.round !== before);
  session.ledger.files[path] = { remoteRev: "2-x", remoteHash: "h2", localHash: "h2" } as unknown as SyncLedger["files"][string];
  return session.round!;
}

const history = (target: Notebook) => syncHistoryStore.get()[`nb-${target.record.id}`] ?? [];
const savedPaths = async (target: Notebook): Promise<string[]> => Object.keys((await readSyncLedger(target.backend))?.files ?? {});

beforeEach(() => {
  h.platform = "desktop";
  h.signedIn = true;
  h.applied = [];
  h.problems = [];
  notebooks.clear();
  resetSyncHistoryForTests();
  h.attach = async (raw): Promise<AttachResult> => {
    const options = raw as AttachWorkspaceSyncOptions;
    const session: Notebook["sessions"][number] = { ledger: options.ledger, persist: options.persistLedger!, round: null };
    notebooks.get(options.record.location)!.sessions.push(session);
    const runner = createSyncRunner({
      syncOnce: () => {
        session.round = deferred<SyncOnceResult>();
        return session.round.promise;
      },
      ...(options.onStatus === undefined ? {} : { onStatus: options.onStatus }),
      ...(options.onSynced === undefined ? {} : { onSynced: options.onSynced }),
      ...(options.onApplied === undefined ? {} : { onApplied: options.onApplied }),
      ...(options.log === undefined ? {} : { log: options.log }),
    });
    const controller = createSyncController({ runner, openStream: () => null });
    return { ok: true, controller, session: { runner, ledger: options.ledger } } as unknown as AttachResult;
  };
});

afterEach(async () => {
  await closeWorkspaceSync();
  setTabLockEnvForTests(null);
});

describe("切换笔记本时旧笔记本还有一轮没跑完", () => {
  it.each([
    ["先关再开", true],
    ["直接打开另一个", false],
  ])("那一轮失败 ⇒ 新笔记本的界面和历史都不变，失败记在旧笔记本名下（%s）", async (_label, closeFirst) => {
    const old = notebook("old");
    const next = notebook("next");
    await openIdle(old);
    const round = await startRound(old, "一.md");
    if (closeFirst) void closeWorkspaceSync();
    await openIdle(next);
    const before = syncUiStore.get();

    round.reject(new SyncProviderError("server", "CouchDB 500"));
    await until(() => history(old).length > 0);
    await tick();

    expect(syncUiStore.get()).toBe(before);
    expect(history(next)).toEqual([]);
    expect(history(old)).toMatchObject([{ kind: "error", message: "CouchDB 500" }]);
    // 失败之前已经推上去的那一篇，账本照样记下。
    await until(async () => (await savedPaths(old)).includes("一.md"));
    expect(await savedPaths(next)).toEqual([]);
  });

  it("那一轮带冲突、带落地路径地收尾 ⇒ 新笔记本的冲突清单不变、界面不按旧路径刷新，旧账本落盘", async () => {
    const old = notebook("old");
    const next = notebook("next");
    await openIdle(old);
    const round = await startRound(old, "二.md");
    void closeWorkspaceSync();
    await openIdle(next);
    const before = syncUiStore.get();

    round.resolve(roundResult({ pushed: 1, conflicts: [{ path: "一.md", kind: "both-modified" }] as never, appliedPaths: ["三.md"] }));
    await until(async () => (await savedPaths(old)).includes("二.md"));
    await tick();

    expect(syncUiStore.get()).toBe(before);
    expect(h.applied).toEqual([]);
    expect(history(next)).toEqual([]);
    expect(history(old)).toMatchObject([{ kind: "synced", pushed: 1, conflicts: 1 }]);
  });

  it("登录失效的旧会话不改账号状态", async () => {
    const old = notebook("old");
    const next = notebook("next");
    await openIdle(old);
    const round = await startRound(old, "一.md");
    void closeWorkspaceSync();
    await openIdle(next);
    round.reject(new SyncProviderError("signed-out", "401"));
    await until(() => history(old).length > 0);
    expect(h.problems).toEqual([]);
  });

  it("没切走时照常：状态、概要、历史、按路径刷新都到界面", async () => {
    const only = notebook("only");
    await openIdle(only);
    const round = await startRound(only, "一.md");
    round.resolve(roundResult({ pushed: 1, appliedPaths: ["一.md"] }));
    await until(() => syncUiStore.get().last?.pushed === 1 && h.applied.length > 0);
    expect(syncUiStore.get().status?.phase).toBe("idle");
    expect(h.applied).toEqual([["一.md"]]);
    expect(history(only)).toMatchObject([{ kind: "synced", pushed: 1 }]);
  });

  it("那一轮收尾前又切回来 ⇒ 迟到的旧账本不盖掉新会话的账本", async () => {
    const old = notebook("old");
    await openIdle(old);
    const round = await startRound(old, "迟到.md");
    void closeWorkspaceSync();
    await openIdle(old);
    const fresh = await startRound(old, "新的.md");
    fresh.resolve(roundResult({ pushed: 1 }));
    await until(async () => (await savedPaths(old)).includes("新的.md"));

    round.resolve(roundResult({ pushed: 1 }));
    await tick();
    await tick();
    expect(await savedPaths(old)).toEqual(["新的.md"]);
  });

  it("裁决途中切走 ⇒ 不动新笔记本的冲突清单，也不替它同步", async () => {
    const old = notebook("old");
    const next = notebook("next");
    await openIdle(old);
    const outcome = deferred<unknown>();
    const entered = deferred<void>();
    h.resolve = () => {
      entered.resolve();
      return outcome.promise;
    };
    const resolving = resolveConflict("一.md", "local");
    // 裁决前要先把编辑器里没落盘的字写下去；等它真的开始裁决了再切走。
    await entered.promise;
    void closeWorkspaceSync();
    await openIdle(next);
    const before = syncUiStore.get();
    const round = next.sessions[0]!.round;

    outcome.resolve({ path: "一.md", ok: true });
    await resolving;
    expect(syncUiStore.get()).toBe(before);
    expect(next.sessions[0]!.round).toBe(round);
    expect(h.applied).toEqual([]);
  });
});

/** 旧那一轮走到「推送、写本机之前先存账本」这一步：存不下去就和引擎一样包成 `SyncRoundError` 停下；存下去了就做完 `done`。 */
async function persistThenFinish(session: Notebook["sessions"][number], done: Partial<SyncOnceResult> = { pushed: 1 }): Promise<void> {
  const round = session.round!;
  await session.persist().then(
    () => round.resolve(roundResult(done)),
    (error: unknown) => round.reject(new SyncRoundError(error)),
  );
  await tick();
  await tick();
}

describe("旧的一轮因为账本封口停下", () => {
  const SEALED = [{ kind: "error", message: "这个笔记本已经关闭，账本不再写入" }];

  it.each([
    ["推送之前，先关再开", true, { pushed: 1 }],
    ["推送之前，直接重新接上", false, { pushed: 1 }],
    ["下载写本机之前，先关再开", true, { pulled: 1 }],
    ["下载写本机之前，直接重新接上", false, { pulled: 1 }],
  ])("同一个笔记本的新会话接替了它 ⇒ 不记失败（%s）", async (_label, closeFirst, done) => {
    const only = notebook("only");
    await openIdle(only);
    await startRound(only, "一.md");
    if (closeFirst) void closeWorkspaceSync();
    await openIdle(only);
    const before = syncUiStore.get();

    await persistThenFinish(only.sessions[0]!, done);
    expect(history(only)).toEqual([]);
    expect(syncUiStore.get()).toBe(before);
  });

  it("封口时新会话还没接好 ⇒ 等它接上再定，不记失败", async () => {
    const only = notebook("only");
    await openIdle(only);
    await startRound(only, "一.md");
    const gate = deferred<void>();
    const attach = h.attach!;
    h.attach = async (options) => {
      await gate.promise;
      return attach(options);
    };
    void closeWorkspaceSync();
    const reopening = openWorkspaceSync(only.record, only.backend);
    await tick();
    await tick();
    await persistThenFinish(only.sessions[0]!);
    gate.resolve();
    await reopening;
    await tick();
    expect(only.sessions).toHaveLength(2);
    expect(history(only)).toEqual([]);
  });

  it("接替之后又切去了别的笔记本 ⇒ 仍然算接替，两边都不记", async () => {
    const old = notebook("old");
    const next = notebook("next");
    await openIdle(old);
    await startRound(old, "一.md");
    void closeWorkspaceSync();
    await openIdle(old);
    void closeWorkspaceSync();
    await openIdle(next);
    await persistThenFinish(old.sessions[0]!);
    expect(history(old)).toEqual([]);
    expect(history(next)).toEqual([]);
  });

  it.each([
    ["同步被关掉", (only: Notebook) => void (only.record = { ...only.record, sync: { ...only.record.sync!, enabled: false } }), []],
    ["登录退出", () => void (h.signedIn = false), []],
    ["新会话没接上", () => void (h.attach = async () => { throw new Error("接不上"); }), [{ kind: "error", message: "接不上" }]],
    [
      "换了云端笔记本",
      (only: Notebook) => void (only.record = { ...only.record, sync: { ...only.record.sync!, notebookId: "nb-另一个" } }),
      [],
    ],
  ])("没有同一个笔记本的新会话接替 ⇒ 照常记（%s）", async (_label, change, others) => {
    const only = notebook("only");
    await openIdle(only);
    await startRound(only, "一.md");
    change(only);
    await openWorkspaceSync(only.record, only.backend);
    await persistThenFinish(only.sessions[0]!);
    expect(history(only)).toMatchObject([...SEALED, ...others]);
  });

  it("接替之后旧那一轮遇到的是服务端错误 ⇒ 照常记", async () => {
    const only = notebook("only");
    await openIdle(only);
    const round = await startRound(only, "一.md");
    void closeWorkspaceSync();
    await openIdle(only);
    round.reject(new SyncProviderError("server", "CouchDB 500"));
    await tick();
    await tick();
    expect(history(only)).toMatchObject([{ kind: "error", message: "CouchDB 500" }]);
  });

  it("账本真的写不进磁盘 ⇒ 照常记，哪怕写到一半时被新会话接替", async () => {
    const only = notebook("only");
    await openIdle(only);
    await startRound(only, "一.md");
    const disk = deferred<void>();
    const write = vi.spyOn(only.backend, "writeText").mockImplementationOnce(() => disk.promise);
    const finishing = persistThenFinish(only.sessions[0]!);
    await until(() => write.mock.calls.length > 0);
    void closeWorkspaceSync();
    const reopening = openWorkspaceSync(only.record, only.backend);
    await tick();
    disk.reject(new Error("ENOSPC"));
    await finishing;
    await reopening;
    await tick();
    expect(history(only).some((item) => item.kind === "error" && item.message.includes("ENOSPC"))).toBe(true);
    expect(history(only).some((item) => item.kind === "error" && item.message.includes("已经关闭"))).toBe(false);
  });
});

describe("同步中重新打开同一个笔记本（真的引擎）", () => {
  it.each([
    ["推送：刚核对完远端，还没存账本", "plan", "push"],
    ["推送：请求已经发出去", "put", "push"],
    ["下载：刚扫描完本机，还没写本机", "scan", "pull"],
  ])("旧那一轮停下，新会话接着同步成功，历史没有失败（%s）", async (_label, stage, direction) => {
    const real = await vi.importActual<typeof import("./attach")>("./attach");
    const remote = createMemoryProvider();
    /** 旧会话的请求停在这里，直到用例放行。 */
    let gate: ReturnType<typeof deferred<void>> | null = null;
    let waiting = 0;
    const hold = async (at: string): Promise<void> => {
      if (gate === null || at !== stage) return;
      waiting += 1;
      await gate.promise;
    };
    let attached = 0;
    const statuses: string[][] = [];
    h.attach = async (raw) => {
      const options = raw as AttachWorkspaceSyncOptions;
      const index = attached;
      attached += 1;
      statuses.push([]);
      const first = index === 0;
      const provider = {
        ...remote,
        tree: async (...args: Parameters<typeof remote.tree>) => {
          const answer = await remote.tree(...args);
          if (first) await hold("plan");
          return answer;
        },
        changes: async (...args: Parameters<typeof remote.changes>) => {
          const answer = await remote.changes(...args);
          if (first) await hold("plan");
          return answer;
        },
        put: async (...args: Parameters<typeof remote.put>) => {
          if (first) await hold("put");
          return remote.put(...args);
        },
      };
      const backend: FileSystemBackend = Object.assign(Object.create(options.backend) as FileSystemBackend, {
        list: async (path: string) => {
          const entries = await options.backend.list(path);
          if (first && path === "") await hold("scan");
          return entries;
        },
      });
      return real.attachWorkspaceSync({
        ...options,
        backend,
        provider: provider as never,
        realtime: false,
        deviceId: "0".repeat(32),
        onStatus: (status) => {
          statuses[index]!.push(status.phase === "error" ? `error:${status.code}` : status.phase);
          options.onStatus?.(status);
        },
      });
    };
    const only = notebook(`real-${stage}-${direction}`);
    const idle = () => until(() => syncUiStore.get().status?.phase === "idle" && syncUiStore.get().last !== null);
    await openWorkspaceSync(only.record, only.backend);
    await idle();

    if (direction === "push") await only.backend.writeText("一.md", "第一段");
    else {
      const bytes = new TextEncoder().encode("第一段");
      remote.seed(idForPath("一.md"), sha256Hex(bytes), bytes);
    }
    gate = deferred<void>();
    void manualSync();
    await until(() => waiting > 0);
    void closeWorkspaceSync();
    await openWorkspaceSync(only.record, only.backend);
    await idle();
    gate.resolve();
    await until(() => statuses[0]!.at(-1) !== "syncing");
    await tick();
    if (direction === "push") expect(statuses[0]!.at(-1)).toBe(stage === "plan" ? "error:ledger-sealed" : "idle");
    expect(await only.backend.readText("一.md")).toBe("第一段");

    // 新会话已经把那一篇同步好了；再改一次照样能同步，不和旧那一轮的冲突。
    await only.backend.writeText("一.md", "第一段，接着写");
    await manualSync();
    expect(syncUiStore.get().status).toMatchObject({ phase: "idle", conflicts: 0 });
    expect(new TextDecoder().decode((await remote.read(idForPath("一.md")))!.bytes)).toBe("第一段，接着写");
    expect(history(only).filter((item) => item.kind !== "synced")).toEqual([]);
    expect(history(only).length).toBeGreaterThan(0);
  });
});

describe("网页端的标签页锁", () => {
  function fakeLocks(): { locks: LockManagerLike; held: Set<string> } {
    const held = new Set<string>();
    return {
      held,
      locks: {
        request: async (name, _options, callback) => {
          if (held.has(name)) return callback(null);
          held.add(name);
          try {
            await callback({ name });
          } finally {
            held.delete(name);
          }
        },
      } as LockManagerLike,
    };
  }

  it("旧笔记本的锁留到那一轮收尾、账本写完才放", async () => {
    h.platform = "web";
    const { locks, held } = fakeLocks();
    setTabLockEnvForTests({ locks, createChannel: null });
    const old = notebook("old");
    const next = notebook("next");
    await openIdle(old);
    const round = await startRound(old, "一.md");
    void closeWorkspaceSync();
    await openIdle(next);
    expect([...held].sort()).toEqual([syncLockKey(next.record), syncLockKey(old.record)].sort());

    round.resolve(roundResult({ pushed: 1 }));
    await until(() => !held.has(syncLockKey(old.record)));
    expect(await savedPaths(old)).toEqual(["一.md"]);
    expect([...held]).toEqual([syncLockKey(next.record)]);
  });

  it("那一轮收尾前又切回来 ⇒ 直接接回自己的锁，不显示「在另一个标签页同步」", async () => {
    h.platform = "web";
    const { locks, held } = fakeLocks();
    setTabLockEnvForTests({ locks, createChannel: null });
    const old = notebook("old");
    await openIdle(old);
    const round = await startRound(old, "一.md");
    void closeWorkspaceSync();
    await openIdle(old);
    expect(syncUiStore.get().reason).toBeNull();
    round.resolve(roundResult());
    await tick();
    expect([...held]).toEqual([syncLockKey(old.record)]);
    await closeWorkspaceSync();
    await until(() => held.size === 0);
  });
});
