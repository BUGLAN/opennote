/**
 * 云端笔记本不存在 / 换了账号之后重新接入（`appSync.rebindWorkspace`）。
 *
 * 真实零件：服务端路由（真 HTTP）、`appSync` 的装配、传输、账本与哈希缓存。
 * 假的只有 CouchDB（`FakeCouch`）、文件系统（内存）与账号模块（凭据由用例直接给）。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { serve } from "@hono/node-server";

const h = vi.hoisted(() => ({
  credentials: null as null | { server: string; token: string; accountId: string },
  encRoot: null as Uint8Array | null,
  accountListeners: new Set<() => void>(),
  storage: new Map<string, string>(),
  requests: [] as string[],
}));
vi.hoisted(() => {
  const storage = h.storage;
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  });
});

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${h.credentials!.server}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${h.credentials!.token}`, "content-type": "application/json" },
  });
}
vi.mock("../src/sync/account", () => ({
  currentCredentials: () => h.credentials,
  currentEncRoot: () => h.encRoot,
  devicePlatform: () => "desktop",
  loadAccount: async () => undefined,
  onAccountChange: (listener: () => void) => {
    h.accountListeners.add(listener);
    return () => h.accountListeners.delete(listener);
  },
  remoteNotebooks: async () => ((await (await call("/v1/notebooks")).json()) as { notebooks: unknown[] }).notebooks,
  createRemoteNotebook: async (input: object) => (await call("/v1/notebooks", { method: "POST", body: JSON.stringify(input) })).json(),
  reportSessionProblem: () => undefined,
}));

import type { NotebookSummary } from "../shared/contract";
import { createApp } from "../server/src/app";
import { AccountStore } from "../server/src/auth/accounts";
import { loadConfig } from "../server/src/config";
import { FakeCouch, couchClient } from "../server/src/couch/fakeCouch.test-helper";
import { openDatabase } from "../server/src/db";
import { rememberWorkspace, updateWorkspaceSync, workspaceStore, type WorkspaceRecord } from "../src/data/workspaces";
import { observeWrites } from "../src/fs/writeObserver";
import { MemoryBackend } from "../src/lib/clip/testing/memoryBackend";
import { closeWorkspaceSync, manualSync, openWorkspaceSync, rebindWorkspace, setWorkspaceSyncEnabled, syncStatusBarInfo, syncUiStore } from "../src/sync/appSync";
import { deriveNotebookKey } from "../src/sync/accountKey";
import { getDeviceId } from "../src/sync/device";
import { ehashOf, notebookKeysFrom } from "../src/sync/crypto";
import { readSyncLedger, writeSyncLedger } from "../src/sync/state";
import { HASH_CACHE_FILE } from "../src/sync/hashCache";

const PASSWORD = "rebind-pass-123";
const fake = new FakeCouch();
let base = "";
let accounts: AccountStore;
let closeServer: () => Promise<void> = async () => undefined;
let counter = 0;

beforeAll(async () => {
  const config = loadConfig({ EXTERNAL_BASE_URL: "http://127.0.0.1:0", COUCH_URL: "http://couchdb:5984", COUCH_USER: "s", COUCH_PASSWORD: "x", COUCH_ADMIN_USER: "a", COUCH_ADMIN_PASSWORD: "x", LOG_LEVEL: "error" });
  const db = openDatabase({ path: ":memory:" });
  accounts = new AccountStore(db);
  const { app } = createApp({ config, db, couch: couchClient(fake), couchAdmin: couchClient(fake) });
  const server = serve({
    fetch: (request: Request) => {
      const url = new URL(request.url);
      h.requests.push(`${request.method} ${url.pathname}${url.search}`);
      return app.fetch(request);
    },
    port: 0,
    hostname: "127.0.0.1",
  });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  closeServer = () => new Promise((resolve) => server.close(() => resolve()));
});
afterAll(() => closeServer());

beforeEach(() => {
  h.encRoot = null;
  h.requests.length = 0;
  workspaceStore.set({ workspaces: [], activeId: null });
  // 不测实时流：用例自己用 `synced()` / `manualSync()` 触发每一轮。
  vi.stubGlobal("EventSource", class { constructor() { throw new Error("no sse"); } });
});
afterEach(async () => {
  await closeWorkspaceSync();
  syncUiStore.set({ phase: "idle", reason: null, status: null, last: null, logs: [] });
});

/** 建一个账号并登录成它（= 设置页里换账号登录）。 */
async function signInAsNewAccount(): Promise<{ accountId: string }> {
  counter += 1;
  const email = `rebind${counter}@example.test`;
  const row = await accounts.create({ email, password: PASSWORD });
  const response = await fetch(`${base}/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD, device: { deviceId: getDeviceId(), name: "d", platform: "desktop" } }),
  });
  h.credentials = { server: base, token: ((await response.json()) as { token: string }).token, accountId: row.id };
  return { accountId: row.id };
}

const remoteList = async (): Promise<NotebookSummary[]> => ((await (await call("/v1/notebooks")).json()) as { notebooks: NotebookSummary[] }).notebooks;
const remoteFiles = async (id: string) => ((await (await call(`/v1/tree?nb=${id}`)).json()) as { files: { did: string; path?: string; hash?: string; ehash?: string }[] }).files;
const until = (check: () => boolean | Promise<boolean>) => vi.waitFor(async () => expect(await check()).toBe(true), { timeout: 5000, interval: 10 });
const phase = () => syncUiStore.get().status?.phase;
/** 接上之后手动跑一轮（实时流不在，否则要等 5 秒的兜底）。 */
const syncOnce = async () => {
  await until(() => syncUiStore.get().phase === "attached");
  await manualSync();
};
const synced = async () => {
  await syncOnce();
  expect(phase()).toBe("idle");
  expect(syncUiStore.get().last).not.toBeNull();
};
const stored = (id: string): WorkspaceRecord => workspaceStore.get().workspaces.find((item) => item.id === id)!;
const refuse = async () => {
  throw new Error("这里不该问要不要合并");
};

/** 一个打开着、已经和云端同步过一轮的笔记本。 */
async function openSynced(cryptoMode: "none" | "user-key" = "none") {
  counter += 1;
  const memory = new MemoryBackend();
  memory.seed("a.md", "# a");
  memory.seed("b.md", "# b");
  const backend = observeWrites(memory);
  const created = rememberWorkspace({ name: `笔记${counter}`, kind: "node", location: `/rebind/${counter}` });
  const record = setWorkspaceSyncEnabled(created, true, cryptoMode)!;
  await openWorkspaceSync(record, backend);
  await synced();
  return { memory, backend, id: record.id, oldId: stored(record.id).sync!.notebookId };
}

async function deleteRemote(id: string): Promise<void> {
  expect((await call(`/v1/notebooks/${id}`, { method: "DELETE" })).status).toBe(204);
}

describe("云端笔记本已不存在", () => {
  it("进入独立状态并停下：不自动重建，之后的本地改动也不再发请求", async () => {
    await signInAsNewAccount();
    const { backend, id, oldId } = await openSynced();
    await deleteRemote(oldId);
    await manualSync();

    expect(phase()).toBe("notebook-gone");
    expect(syncStatusBarInfo(syncUiStore.get(), true)).toMatchObject({ tone: "error", label: "云端笔记本已不存在" });
    // 旧笔记本的清单（冲突、待确认删除）没有会话能处理了，不再挂着。
    expect(syncUiStore.get()).toMatchObject({ last: null, pendingDeletions: [] });

    h.requests.length = 0;
    await backend.writeText("a.md", "# a 改过");
    await new Promise((resolve) => setTimeout(resolve, 1500)); // 比去抖的 1200ms 长
    expect(await manualSync()).toBeNull();
    expect(h.requests).toEqual([]);
    expect(await remoteList()).toEqual([]);
    expect(stored(id).sync!.notebookId).toBe(oldId);
  });

  it("重新打开应用也不自动重建，仍停在这个状态", async () => {
    await signInAsNewAccount();
    const { backend, id, oldId } = await openSynced();
    await closeWorkspaceSync();
    await deleteRemote(oldId);
    await openWorkspaceSync(stored(id), backend);
    await syncOnce();
    expect(phase()).toBe("notebook-gone");
    expect(await remoteList()).toEqual([]);
  });

  it("★ 重新上传：全部文件进新笔记本，旧账本、旧游标、旧的待处理冲突都不带过来", async () => {
    await signInAsNewAccount();
    const { memory, backend, id, oldId } = await openSynced();
    await closeWorkspaceSync();
    // 旧账本里挂着一条没裁决的冲突，本机这篇也还是改过的。
    const old = (await readSyncLedger(backend))!;
    old.files["a.md"]!.pendingConflict = { kind: "both-modified", localId: "旧-本地", remoteId: "旧-远端", at: 1 };
    await writeSyncLedger(backend, old);
    await deleteRemote(oldId);
    await openWorkspaceSync(stored(id), backend);
    await syncOnce();
    expect(phase()).toBe("notebook-gone");

    h.requests.length = 0;
    expect(await rebindWorkspace(stored(id), refuse)).toBe(true);
    await synced();

    const newId = stored(id).sync!.notebookId;
    expect(newId).not.toBe(oldId);
    expect((await remoteFiles(newId)).map((file) => file.path).sort()).toEqual(["a.md", "b.md"]);
    expect(syncUiStore.get().last).toMatchObject({ pushed: 2, conflicts: [] });
    // 旧 id 一次都没再访问；新笔记本的第一轮没有拿旧游标去问增量。
    expect(h.requests.filter((line) => line.includes(oldId))).toEqual([]);
    expect(h.requests.filter((line) => line.includes("since="))).toEqual([]);

    await closeWorkspaceSync();
    const ledger = (await readSyncLedger(backend))!;
    expect(ledger.remote.notebookId).toBe(newId);
    expect(Object.values(ledger.files).filter((file) => file.pendingConflict)).toEqual([]);
    expect(memory.text("a.md")).toBe("# a");
  });

  it("关掉同步再打开也能恢复（不再绑旧 id）", async () => {
    await signInAsNewAccount();
    const { id, oldId } = await openSynced();
    await deleteRemote(oldId);
    await manualSync();
    setWorkspaceSyncEnabled(stored(id), false);
    expect(await remoteList()).toEqual([]);
    setWorkspaceSyncEnabled(stored(id), true);
    await synced();
    expect((await remoteList()).map((item) => item.notebookId)).toEqual([stored(id).sync!.notebookId]);
    expect(stored(id).sync!.notebookId).not.toBe(oldId);
  });

  it("云端已有同名笔记本：先问；不同意什么都不变，同意就合并过去而不是再建一个", async () => {
    await signInAsNewAccount();
    const { id, oldId } = await openSynced();
    await deleteRemote(oldId);
    await manualSync();
    const twin = (await (await call("/v1/notebooks", { method: "POST", body: JSON.stringify({ name: stored(id).name, cryptoMode: "none" }) })).json()) as NotebookSummary;

    expect(await rebindWorkspace(stored(id), async () => false)).toBe(false);
    expect(phase()).toBe("notebook-gone");
    expect(stored(id).sync!.notebookId).toBe(oldId);

    const asked: string[] = [];
    await rebindWorkspace(stored(id), async (existing) => (asked.push(existing.notebookId), true));
    await synced();
    expect(asked).toEqual([twin.notebookId]);
    expect((await remoteList()).map((item) => item.notebookId)).toEqual([twin.notebookId]);
    expect((await remoteFiles(twin.notebookId)).length).toBe(2);
  });

  it("★ 加密笔记本重新上传后仍是加密的，内容标识按新笔记本的密钥重算（不沿用旧哈希缓存）", async () => {
    await signInAsNewAccount();
    h.encRoot = new Uint8Array(32).fill(7);
    const { memory, id, oldId } = await openSynced("user-key");
    await until(() => memory.files.has(HASH_CACHE_FILE));
    await deleteRemote(oldId);
    await manualSync();
    expect(phase()).toBe("notebook-gone");
    // 开关走的是「默认不加密」的入口，同样不许把它变成明文。
    setWorkspaceSyncEnabled(stored(id), false);
    setWorkspaceSyncEnabled(stored(id), true, "none");
    await synced();

    // 关掉又马上打开只算一次重新接入，不会在云端留下两个笔记本。
    expect(await remoteList()).toHaveLength(1);
    const { notebookId: newId, cryptoMode } = stored(id).sync!;
    expect(newId).not.toBe(oldId);
    expect(cryptoMode).toBe("user-key");
    expect((await remoteList())[0]).toMatchObject({ notebookId: newId, cryptoMode: "user-key" });
    const keys = notebookKeysFrom(deriveNotebookKey(h.encRoot, newId));
    const expected = ["# a", "# b"].map((text) => ehashOf(keys, new TextEncoder().encode(text))).sort();
    const pushed = (await remoteFiles(newId)).filter((file) => !file.did.startsWith("m:")).map((file) => file.ehash ?? file.hash);
    expect(pushed.sort()).toEqual(expected);
  });

  it("笔记本还在、只是它的库读不到（同样回 404）⇒ 照旧报错，不说「已不存在」", async () => {
    await signInAsNewAccount();
    await openSynced();
    const databases = new Map(fake.databases);
    fake.databases.clear();
    try {
      await manualSync();
      expect(phase()).toBe("error");
    } finally {
      for (const [name, docs] of databases) fake.databases.set(name, docs);
    }
  });
});

describe("换了账号", () => {
  it("★ 不访问旧账号的笔记本，也不自动传到新账号；用户点了才新建", async () => {
    await signInAsNewAccount();
    const { id, oldId } = await openSynced();

    const { accountId } = await signInAsNewAccount();
    h.requests.length = 0;
    for (const listener of h.accountListeners) listener();
    await until(() => syncUiStore.get().reason === "other-account");
    expect(await manualSync()).toBeNull();
    expect(h.requests).toEqual([]);
    expect(syncStatusBarInfo(syncUiStore.get(), true)?.label).toBe("同步账号不一致");
    expect(await remoteList()).toEqual([]);

    await rebindWorkspace(stored(id), refuse);
    await synced();
    expect(stored(id).sync).toMatchObject({ accountRef: accountId, enabled: true });
    expect((await remoteFiles(stored(id).sync!.notebookId)).length).toBe(2);
    expect(h.requests.filter((line) => line.includes(oldId))).toEqual([]);
  });

  it("换回原来的账号 ⇒ 接着用原来的笔记本", async () => {
    await signInAsNewAccount();
    const original = h.credentials;
    const { id, oldId } = await openSynced();
    await signInAsNewAccount();
    for (const listener of h.accountListeners) listener();
    await until(() => syncUiStore.get().reason === "other-account");
    h.credentials = original;
    for (const listener of h.accountListeners) listener();
    await synced();
    expect(stored(id).sync!.notebookId).toBe(oldId);
  });

  it("新账号下关掉再打开同步 ⇒ 不沿用旧 id", async () => {
    await signInAsNewAccount();
    const { id, oldId } = await openSynced();
    await closeWorkspaceSync();
    const { accountId } = await signInAsNewAccount();
    setWorkspaceSyncEnabled(stored(id), false);
    expect(setWorkspaceSyncEnabled(stored(id), true)!.sync).toMatchObject({ notebookId: "", accountRef: accountId });
    expect(oldId).not.toBe("");
  });

  it("旧配置没记账号 ⇒ 照常同步，成功一轮后补上", async () => {
    const { accountId } = await signInAsNewAccount();
    const { id, backend } = await openSynced();
    await closeWorkspaceSync();
    const legacy = updateWorkspaceSync(id, { ...stored(id).sync!, accountRef: "" })!;
    await openWorkspaceSync(legacy, backend);
    await synced();
    expect(stored(id).sync!.accountRef).toBe(accountId);
  });
});
