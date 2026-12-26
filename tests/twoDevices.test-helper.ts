/**
 * 两台设备共用一个笔记本的端到端夹具：真服务端路由（真 HTTP）+ `FakeCouch` + 真磁盘 +
 * 生产接线（`attachWorkspaceSync`，带游标、哈希缓存、检查点）。
 *
 * 和 `sync.e2e.test.ts` 里那套的差别：这里能在**某一个请求 / 某一次读写盘**的前后插进动作
 * （`device.hooks`），用来复现「同步进行到一半，另一台设备 / 用户又改了东西」。
 *
 * 用法：
 *
 * ```ts
 * const world = await makeSyncWorld();           // beforeAll；afterAll 里 world.close()
 * const { a, b } = await world.pair();           // 同一账号、同一笔记本、两台设备
 * await a.write("a.md", "1"); await a.sync(); await b.sync();
 * b.hooks.send = async (request, next) => { … return next(); };
 * ```
 */
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";

import { createApp } from "../server/src/app";
import { AccountStore } from "../server/src/auth/accounts";
import { seedAccount } from "../server/src/auth/testAccounts.test-helper";
import { loadConfig } from "../server/src/config";
import { FakeCouch, couchAdminClient, couchClient } from "../server/src/couch/fakeCouch.test-helper";
import { openDatabase } from "../server/src/db";
import type { FileSystemBackend } from "../src/fs/types";
import { deriveNotebookKey } from "../src/sync/accountKey";
import { attachWorkspaceSync } from "../src/sync/attach";
import { createMemoryCursorStore, type CursorStore } from "../src/sync/cursor";
import { derivePathMapKey } from "../src/sync/crypto";
import type { SyncOnceResult } from "../src/sync/engine";
import { createHashCache } from "../src/sync/hashCache";
import { fetchSend, type HttpRequest, type HttpResponse } from "../src/sync/http";
import { createOpenNoteProvider } from "../src/sync/providers/opennote";
import type { SyncStatus } from "../src/sync/runner";
import { createSyncLedger, readSyncLedger, writeSyncLedger } from "../src/sync/state";
import type { EventStreamLike } from "../src/sync/stream";

/** 在某次读写盘 / 某个请求的前后插进来的动作；抛错就等于那一次操作失败。 */
export interface DeviceHooks {
  onList?(path: string): unknown;
  /** 每读一次文件信息调一次；`list` 会给目录里的每一项都读一次。 */
  onStat?(path: string): unknown;
  onRead?(path: string): unknown;
  onWrite?(path: string): unknown;
  afterWrite?(path: string): unknown;
  onRemove?(path: string): unknown;
  send?(request: HttpRequest, next: () => Promise<HttpResponse>): Promise<HttpResponse>;
}

function diskBackend(root: string, hooks: DeviceHooks): FileSystemBackend {
  const full = (path: string): string => join(root, ...path.split("/").filter(Boolean));
  const makeParent = async (path: string): Promise<void> => void (await fs.mkdir(join(full(path), ".."), { recursive: true }));
  return {
    kind: "node",
    label: "two-devices",
    canWrite: true,
    async list(path) {
      await hooks.onList?.(path);
      const out = [];
      for (const entry of await fs.readdir(full(path), { withFileTypes: true })) {
        await hooks.onStat?.(path === "" ? entry.name : `${path}/${entry.name}`);
        const stat = await fs.stat(join(full(path), entry.name));
        out.push({ name: entry.name, kind: entry.isDirectory() ? ("directory" as const) : ("file" as const), size: stat.size, mtimeMs: stat.mtimeMs });
      }
      return out;
    },
    async readText(path) {
      await hooks.onRead?.(path);
      return fs.readFile(full(path), "utf8");
    },
    async readBytes(path) {
      await hooks.onRead?.(path);
      return new Uint8Array(await fs.readFile(full(path)));
    },
    async writeText(path, text) {
      await hooks.onWrite?.(path);
      await makeParent(path);
      await fs.writeFile(full(path), text);
      await hooks.afterWrite?.(path);
    },
    async writeBytes(path, data) {
      await hooks.onWrite?.(path);
      await makeParent(path);
      await fs.writeFile(full(path), data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data);
      await hooks.afterWrite?.(path);
    },
    async mkdir(path) {
      await fs.mkdir(full(path), { recursive: true });
    },
    async remove(path, options) {
      await hooks.onRemove?.(path);
      await fs.rm(full(path), { recursive: options?.recursive ?? false, force: true });
    },
    async move(from, to) {
      await makeParent(to);
      await fs.rename(full(from), full(to));
    },
    exists: (path) => fs.stat(full(path)).then(() => true, () => false),
    async stat(path) {
      await hooks.onStat?.(path);
      return fs.stat(full(path)).then((stat) => ({ size: stat.size, mtimeMs: stat.mtimeMs }), () => null);
    },
  };
}

export interface DeviceOptions {
  /** 给了就是加密笔记本。 */
  encRoot?: Uint8Array;
  /** 接着用一个已有的目录（重开应用）；不给就新建临时目录。 */
  root?: string;
  cursorStore?: CursorStore;
  gitignoreText?: string;
  /** 给了就开实时流（默认不开，同步只由 `sync()` 触发）。 */
  openEventStream?: (url: string) => EventStreamLike;
}

export async function makeSyncWorld(env: Record<string, string> = {}) {
  const fake = new FakeCouch();
  const db = openDatabase({ path: ":memory:" });
  const config = loadConfig({
    EXTERNAL_BASE_URL: "http://127.0.0.1:0",
    COUCH_URL: "http://couchdb:5984",
    COUCH_USER: "sync-service",
    COUCH_PASSWORD: "sync-pw",
    COUCH_ADMIN_USER: "admin",
    COUCH_ADMIN_PASSWORD: "admin-pw",
    LOG_LEVEL: "error",
    // 用例一秒内能打出几千个请求：限流另有用例，这里放开。
    ACCOUNT_REQUESTS_PER_MINUTE: "100000",
    GLOBAL_REQUESTS_PER_MINUTE: "100000",
    ...env,
  });
  const { app } = createApp({ config, db, couch: couchClient(fake), couchAdmin: couchAdminClient(fake) });
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const accounts = new AccountStore(db);
  const roots: string[] = [];
  let counter = 0;
  const nextId = (): number => (counter += 1);


  const createNotebook = async (token: string, cryptoMode: "none" | "user-key"): Promise<string> => {
    const response = await fetch(`${baseUrl}/v1/notebooks`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ name: `笔记本 ${nextId()}`, cryptoMode }),
    });
    if (!response.ok) throw new Error(`建笔记本失败：${response.status} ${await response.text()}`);
    return ((await response.json()) as { notebookId: string }).notebookId;
  };

  const openDevice = async (accountId: string, notebookId: string, options: DeviceOptions = {}) => {
    const { encRoot } = options;
    const cryptoMode = encRoot === undefined ? ("none" as const) : ("user-key" as const);
    const deviceId = nextId().toString(16).padStart(32, "0");
    // 直接发会话令牌，不走登录接口（那里测的不是同步）。
    const authToken = accounts.createSession({ accountId, kind: "device", deviceId }).token;
    const root = options.root ?? (await fs.mkdtemp(join(tmpdir(), "opennote-two-devices-")));
    roots.push(root);
    const hooks: DeviceHooks = {};
    const backend = diskBackend(root, hooks);
    const ledger = (await readSyncLedger(backend)) ?? createSyncLedger({ baseUrl, notebookId, cryptoMode, protocolVersion: 2 });
    const cursorStore = options.cursorStore ?? createMemoryCursorStore();
    const statuses: SyncStatus[] = [];
    const applied: string[] = [];
    const logs: string[] = [];
    /** 发出去的请求，形如 `PUT /v1/file`（不含查询串），按发送顺序。 */
    const requests: string[] = [];
    let last: SyncOnceResult | null = null;

    const send = fetchSend();
    const provider = createOpenNoteProvider({
      baseUrl,
      notebookId,
      authToken,
      cryptoMode,
      deviceId,
      maxRetries: 1,
      baseDelayMs: 5,
      requestsPerSecond: 0,
      send: (request) => {
        requests.push(`${request.method} ${new URL(request.url).pathname}`);
        return hooks.send ? hooks.send(request, () => send(request)) : send(request);
      },
    });
    const attached = await attachWorkspaceSync({
      record: {
        id: root,
        name: "两台设备",
        kind: "node",
        location: root,
        addedAt: 1,
        lastOpenedAt: 1,
        sync: { enabled: true, baseUrl, notebookId, cryptoMode, accountRef: "test" },
      },
      backend,
      ledger,
      authToken,
      provider,
      deviceId,
      cursorStore,
      hashCache: createHashCache(cryptoMode),
      gitignoreText: options.gitignoreText ?? "",
      realtime: options.openEventStream !== undefined,
      ...(options.openEventStream === undefined ? {} : { openEventStream: options.openEventStream }),
      ...(encRoot === undefined
        ? {}
        : { notebookKeyForNotebook: (id: string) => deriveNotebookKey(encRoot, id), pathMapKey: derivePathMapKey(encRoot) }),
      onApplied: (paths) => applied.push(...paths),
      onStatus: (status) => statuses.push(status),
      onSynced: (result) => {
        last = result;
      },
      log: (line) => logs.push(line),
    });
    if (!attached.ok) throw new Error(attached.message);
    const { session, controller } = attached;
    const full = (path: string): string => join(root, ...path.split("/"));

    return {
      root,
      backend,
      hooks,
      ledger,
      session,
      controller,
      provider,
      cursorStore,
      authToken,
      deviceId,
      statuses,
      applied,
      logs,
      requests,
      /** 最近一轮**成功**的结果。 */
      last: (): SyncOnceResult | null => last,
      /** 直接改磁盘（等于用户 / 别的编辑器落盘），不经过 `hooks`。 */
      async write(path: string, content: string | Uint8Array): Promise<void> {
        await fs.mkdir(join(full(path), ".."), { recursive: true });
        await fs.writeFile(full(path), content);
      },
      /** 读磁盘上的正文；文件不在时是 `null`。 */
      read: (path: string): Promise<string | null> => fs.readFile(full(path), "utf8").catch(() => null),
      remove: (path: string): Promise<void> => fs.rm(full(path), { recursive: true, force: true }),
      async move(from: string, to: string): Promise<void> {
        await fs.mkdir(join(full(to), ".."), { recursive: true });
        await fs.rename(full(from), full(to));
      },
      /** 笔记本里的全部文件（不含 `.opennote/`），已排序。 */
      async files(): Promise<string[]> {
        const entries = await fs.readdir(root, { recursive: true, withFileTypes: true });
        return entries
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1).replaceAll("\\", "/"))
          .filter((path) => !path.startsWith(".opennote"))
          .sort();
      },
      /** 手动同步一次；失败时 `result` 为 `null`，原因在 `status` 里。 */
      async sync(): Promise<{ result: SyncOnceResult | null; status: SyncStatus }> {
        const result = await session.syncNow();
        return { result, status: session.status() };
      },
      /** 把账本写进 `.opennote/sync.json`（之后用同一个 `root` 再开一台 = 重开应用）。 */
      persist: (): Promise<void> => writeSyncLedger(backend, ledger),
    };
  };

  return {
    baseUrl,
    fake,
    db,
    openDevice,
    /** 一个新账号 + 一个新笔记本 + 两台设备。 */
    async pair(options: { encRoot?: Uint8Array } = {}) {
      const { id: accountId, token } = seedAccount(accounts);
      const notebookId = await createNotebook(token, options.encRoot === undefined ? "none" : "user-key");
      const a = await openDevice(accountId, notebookId, options);
      const b = await openDevice(accountId, notebookId, options);
      return { accountId, token, notebookId, a, b };
    },
    async close(): Promise<void> {
      for (const root of roots) await fs.rm(root, { recursive: true, force: true });
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        if ("closeAllConnections" in server) server.closeAllConnections();
      });
    },
  };
}

export type SyncWorld = Awaited<ReturnType<typeof makeSyncWorld>>;
export type TestDevice = Awaited<ReturnType<SyncWorld["openDevice"]>>;
