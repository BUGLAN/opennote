/**
 * 切换笔记本时，旧笔记本还有一轮没跑完：它的结果只能落在**它自己**身上
 * （账本、按 notebookId 记的历史），不能出现在新笔记本的界面上。
 *
 * 只替换 `attachWorkspaceSync`：会话里的 `syncOnce` 由用例决定什么时候、以什么结果收尾，
 * 调度器（`createSyncRunner`）、绑定、账本写盘队列、历史都是真的。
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
  attach: null as null | ((options: unknown) => Promise<unknown>),
  applied: [] as string[][],
  problems: [] as string[],
  resolve: null as null | (() => Promise<unknown>),
}));

vi.mock("./account", () => ({
  createRemoteNotebook: async () => {
    throw new Error("用例里的笔记本都已经对上云端");
  },
  currentCredentials: () => ({ server: "https://sync.example.test", token: "t", accountId: "acc", email: "a@example.test", deviceName: "d" }),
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
  sessions: { ledger: SyncLedger; round: ReturnType<typeof deferred<SyncOnceResult>> | null }[];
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
  h.applied = [];
  h.problems = [];
  notebooks.clear();
  resetSyncHistoryForTests();
  h.attach = async (raw): Promise<AttachResult> => {
    const options = raw as AttachWorkspaceSyncOptions;
    const session: Notebook["sessions"][number] = { ledger: options.ledger, round: null };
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
