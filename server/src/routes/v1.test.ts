/**
 * `/v1/*` 的用例。
 *
 * ## 这里钉住的是「适配层」的对外承诺
 *
 * - **越权一律 404，且与「不存在」不可区分**（M1–M3）—— 多账号的核心断言；
 * - **`path` 只在明文模式出现**（E2EE 下服务端看不到路径，§3.4）；
 * - **`If-Match` 对不上 → 409 + 当前值**（客户端要靠它做三方 diff，§4.7 设计点 3）；
 * - **正文走原始字节**，不包 JSON/base64（§4.7 设计点 7）；
 * - **`truncated` 如实上报**（§6.4 规则 1）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { MAX_DOC_PATH_LENGTH, MIN_SUPPORTED_PROTOCOL_VERSION, PROTOCOL_VERSION } from "../../../shared/contract";
import { idForPath } from "../../../shared/paths";
import { FakeCouch, couchClient } from "../couch/fakeCouch.test-helper";
import type { AccountStore } from "../auth/accounts";
import { seedAccount, testAccountStore } from "../auth/testAccounts.test-helper";
import { NotebookStore } from "../notebooks";
import { createV1Routes } from "./v1";
import { loadConfig, type ServerConfig } from "../config";

vi.mock("../db", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as object),
    openDatabase: (options: { path: string }) => (actual as { openDatabase: (o: unknown) => DatabaseSync }).openDatabase({ ...options, path: ":memory:" }),
  };
});

import { openDatabase } from "../db";

const ENV: Record<string, string> = {
  EXTERNAL_BASE_URL: "https://notes.example.com",
  COUCH_URL: "http://couchdb:5984",
  COUCH_USER: "sync-service",
  COUCH_PASSWORD: "pw",
  COUCH_ADMIN_USER: "admin",
  COUCH_ADMIN_PASSWORD: "apw",
};

interface World {
  fake: FakeCouch;
  accounts: AccountStore;
  notebooks: NotebookStore;
  config: ServerConfig;
  app: Hono;
  couch: ReturnType<typeof couchClient>;
  /** 造一个账号并返回它的令牌。 */
  account(): { id: string; token: string; deviceId: string };
  /** 造一个笔记本（直接建行，跳过置备 —— 置备另有用例）。 */
  notebook(ownerId: string, name?: string, cryptoMode?: "none" | "user-key"): { id: string; dbName: string };
}

interface WorldOptions {
  env?: Record<string, string>;
  now?: () => number;
}

function makeWorld(options: WorldOptions = {}): World {
  const db = openDatabase({ path: ":memory:" });
  const fake = new FakeCouch();
  const accounts = testAccountStore(db);
  const notebooks = new NotebookStore(db);
  const config = loadConfig({ ...ENV, ...options.env });
  const couch = couchClient(fake);
  // 测试里 admin 与运行时用同一个假客户端（真实部署里是两套凭据）。
  const deps = {
    accounts,
    notebooks,
    config,
    couch,
    couchAdmin: couch,
    audit: (event: Parameters<NotebookStore["audit"]>[0]) => notebooks.audit(event),
    ...(options.now === undefined ? {} : { now: options.now }),
  };
  const app = new Hono();
  app.route("/v1", createV1Routes(deps));
  return {
    fake,
    accounts,
    notebooks,
    config,
    app,
    couch,
    account() {
      const { id, token, deviceId } = seedAccount(accounts);
      return { id, token, deviceId };
    },
    notebook(ownerId, name = "笔记本", cryptoMode = "none") {
      const row = notebooks.create({ ownerId, name, cryptoMode });
      // 模拟置备已经把库建出来了。
      fake.databases.set(row.db_name, new Map());
      return { id: row.id, dbName: row.db_name };
    },
  };
}

/** 发一个请求（Hono 的 `app.request` 直接吃 `Request`）。 */
function call(world: World, path: string, init: RequestInit = {}): Promise<Response> {
  return Promise.resolve(world.app.request(`http://localhost${path}`, init));
}

function auth(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function hashOf(value: string | Uint8Array): string {
  return createHash("sha256")
    .update(typeof value === "string" ? new TextEncoder().encode(value) : value)
    .digest("hex");
}

async function putTextVersion(
  world: World,
  notebookId: string,
  token: string,
  did: string,
  text: string,
  ifMatch?: string,
): Promise<{ hash: string; rev: string }> {
  const response = await call(world, `/v1/file?nb=${notebookId}&did=${encodeURIComponent(did)}`, {
    method: "PUT",
    headers: {
      ...auth(token),
      "x-opennote-hash": hashOf(text),
      ...(ifMatch === undefined ? {} : { "if-match": ifMatch }),
    },
    body: text,
  });
  expect(response.status).toBe(ifMatch === undefined ? 201 : 200);
  return (await response.json()) as { hash: string; rev: string };
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("§4.7 · `/v1/health`：公开、且是协议闸门", () => {
  it("无需鉴权就能拿到协议版本与 CouchDB 版本", async () => {
    const world = makeWorld();
    const response = await call(world, "/v1/health");
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(body.minSupportedProtocolVersion).toBe(MIN_SUPPORTED_PROTOCOL_VERSION);
    expect(body.couchVersion).toBe("3.3.3-fake");
    // 客户端在「服务器地址」失焦时据此决定显示哪些登录方式（没给 settings 时按默认值报）。
    expect(body.auth).toEqual({ password: true, github: false });
    expect(body.registration).toBe("invite");
    expect(body.setupRequired).toBe(true);
  });

  it("CouchDB 不通时**也要能报健康**（否则控制台连「哪里坏了」都看不到）", async () => {
    const world = makeWorld();
    /*
     * ⚠️ 用**新的客户端**来模拟故障，而不是替换 `world.fake.fetchImpl`：
     * `CouchClient` 在构造时就把 `fetchImpl` 捕获住了（`this.fetchImpl = options.fetchImpl`），
     * 事后替换那个字段对已经建好的实例没有任何效果 —— 第一版就是这么写的，
     * 于是这条用例读到的是**正常**的 3.3.3-fake，看起来像「回到健康」。
     */
    const broken = new Hono();
    broken.route(
      "/v1",
      createV1Routes({
        accounts: world.accounts,
        notebooks: world.notebooks,
        config: world.config,
        couch: new (await import("../couch/client")).CouchClient({
          baseUrl: "http://couchdb:5984",
          user: "u",
          password: "p",
          fetchImpl: (async () => {
            throw new Error("ECONNREFUSED");
          }) as unknown as typeof fetch,
        }),
        couchAdmin: world.couch,
      }),
    );
    const response = await broken.request("http://localhost/v1/health");
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.couchVersion).toBeNull();
    expect(body.protocolVersion).toBe(PROTOCOL_VERSION);
  });

  it("CouchDB 版本在短 TTL 内缓存，并发请求也只探测一次", async () => {
    let clock = 1_000_000;
    const world = makeWorld({ now: () => clock });
    const probes = () => world.fake.calls.filter((call) => call === "GET /").length;

    // 首屏并发：只允许一个请求穿透到 CouchDB。
    const first = await Promise.all(Array.from({ length: 5 }, () => call(world, "/v1/health")));
    expect(first.every((response) => response.status === 200)).toBe(true);
    expect(probes()).toBe(1);

    // TTL 内继续请求：仍不再探测。
    await call(world, "/v1/health");
    expect(probes()).toBe(1);

    // TTL 过后才重新探测；并发的这一波仍只算一次。
    clock += world.config.healthCouchVersionCacheMs;
    await Promise.all(Array.from({ length: 3 }, () => call(world, "/v1/health")));
    expect(probes()).toBe(2);
  });

  it("CouchDB 版本探测失败会缓存，并在健康检查专用超时内返回", async () => {
    let attempts = 0;
    let aborts = 0;
    const hanging = new (await import("../couch/client")).CouchClient({
      baseUrl: "http://couchdb:5984",
      user: "u",
      password: "p",
      fetchImpl: ((_input: string | URL | Request, init?: RequestInit) => {
        attempts += 1;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              aborts += 1;
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            },
            { once: true },
          );
        });
      }) as typeof fetch,
    });
    const config = loadConfig({ ...ENV, HEALTH_COUCH_TIMEOUT_MS: "20", HEALTH_COUCH_VERSION_CACHE_MS: "1000" });
    const app = new Hono();
    const db = openDatabase({ path: ":memory:" });
    const accounts = testAccountStore(db);
    const notebooks = new NotebookStore(db);
    app.route(
      "/v1",
      createV1Routes({ accounts, notebooks, config, couch: hanging, couchAdmin: hanging }),
    );

    // 假时钟：只拨 20ms 就要返回；缓存的 1 秒也不会因为机器忙而提前过期。
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const probing = app.request("http://localhost/v1/health");
      await vi.advanceTimersByTimeAsync(19);
      expect(aborts).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(aborts).toBe(1);
      const first = await probing;
      const firstBody = (await first.json()) as Record<string, unknown>;
      expect(first.status).toBe(200);
      expect(firstBody.couchVersion).toBeNull();

      // 失败结果也缓存：CouchDB 持续不通时，后续健康检查不再撞同一个超时。
      const second = await app.request("http://localhost/v1/health");
      expect(((await second.json()) as Record<string, unknown>).couchVersion).toBeNull();
      expect(attempts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("`webBuildHash` 默认 null，设了环境变量就报出来（§5.6⑤ 的可核对性）", async () => {
    const world = makeWorld();
    expect(((await (await call(world, "/v1/health")).json()) as Record<string, unknown>).webBuildHash).toBeNull();
    process.env.OPENNOTE_WEB_BUILD_HASH = "sha256-abc";
    try {
      expect(((await (await call(world, "/v1/health")).json()) as Record<string, unknown>).webBuildHash).toBe("sha256-abc");
    } finally {
      delete process.env.OPENNOTE_WEB_BUILD_HASH;
    }
  });
});

describe("§10.1 M1–M3 · 越权是 404，且与「不存在」不可区分", () => {
  it("M1/M2 · 非成员请求别人的笔记本 → 404", async () => {
    const world = makeWorld();
    const alice = world.account();
    const bob = world.account();
    const notebook = world.notebook(alice.id);

    for (const path of [`/v1/tree?nb=${notebook.id}`, `/v1/changes?nb=${notebook.id}`, `/v1/file?nb=${notebook.id}&did=f:abc`]) {
      const response = await call(world, path, { headers: auth(bob.token) });
      expect(response.status, `${path} 应当 404`).toBe(404);
    }
    // 也不接受写入。
    const write = await call(world, `/v1/file?nb=${notebook.id}&did=f:abc`, { method: "PUT", headers: auth(bob.token), body: "x" });
    expect(write.status).toBe(404);
  });

  it("M3 · 猜一个不存在的 notebookId 与「存在但无权」**返回完全一样**", async () => {
    const world = makeWorld();
    const alice = world.account();
    const bob = world.account();
    const notebook = world.notebook(alice.id);

    const unauthorized = await call(world, `/v1/tree?nb=${notebook.id}`, { headers: auth(bob.token) });
    const nonexistent = await call(world, `/v1/tree?nb=11111111-2222-4333-8444-555555555555`, { headers: auth(bob.token) });
    expect(unauthorized.status).toBe(404);
    expect(nonexistent.status).toBe(404);
    // ★ 文案也必须一样 —— 否则「换一句话」就是一次信息泄露。
    expect(await unauthorized.text()).toBe(await nonexistent.text());
  });

  it("M4 · viewer 尝试写 → **403**（他知道这个笔记本存在）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const bob = world.account();
    const notebook = world.notebook(alice.id);
    world.notebooks.createInvite({ codeHash: "h1", notebookId: notebook.id, role: "viewer", createdBy: alice.id });
    world.notebooks.joinByInvite("h1", bob.id);

    // 读得到。
    expect((await call(world, `/v1/tree?nb=${notebook.id}`, { headers: auth(bob.token) })).status).toBe(200);
    // 写不了，且是 403（不是 404）。
    const write = await call(world, `/v1/file?nb=${notebook.id}&did=f:a`, { method: "PUT", headers: auth(bob.token), body: "x" });
    expect(write.status).toBe(403);
  });

  it("没有令牌 / 令牌无效 → 401", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    expect((await call(world, `/v1/tree?nb=${notebook.id}`)).status).toBe(401);
    expect((await call(world, `/v1/tree?nb=${notebook.id}`, { headers: auth("bad-token-but-long-enough-xxxxxxxx") })).status).toBe(401);
  });

  it("禁用账号 → 403（与「令牌无效」区分开，§4.4 纪律 5）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    world.accounts.setStatus(alice.id, "disabled");
    const response = await call(world, `/v1/tree?nb=${notebook.id}`, { headers: auth(alice.token) });
    expect(response.status).toBe(403);
    expect(((await response.json()) as { code: string }).code).toBe("disabled");
  });

  it("缺少 `nb` 参数 → 400", async () => {
    const world = makeWorld();
    const alice = world.account();
    expect((await call(world, "/v1/tree", { headers: auth(alice.token) })).status).toBe(400);
  });
});

describe("§3.4 / §4.7 设计点 2 · `path` 只在明文模式出现", () => {
  it("模式 A：树条目带 `path`（新设备靠它反查出本地路径）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id, "明文", "none");
    const did = idForPath("notes/a.md");
    world.fake.databases.get(notebook.dbName)!.set(did, { _id: did, _rev: "1-a", path: "notes/a.md", hash: "a".repeat(64), size: 3 });

    const body = (await (await call(world, `/v1/tree?nb=${notebook.id}`, { headers: auth(alice.token) })).json()) as {
      files: { did: string; path?: string; hash?: string }[];
    };
    expect(body.files).toHaveLength(1);
    expect(body.files[0]!.did).toBe(did);
    expect(body.files[0]!.path).toBe("notes/a.md");
    expect(body.files[0]!.hash).toBe("a".repeat(64));
  });

  it("模式 B：树条目**没有** `path`，只有 `ehash`（服务端看不到明文路径）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id, "加密", "user-key");
    world.fake.databases.get(notebook.dbName)!.set(`h:${"a".repeat(32)}`, {
      _id: `h:${"a".repeat(32)}`,
      _rev: "1-b",
      epath: "base64(iv||ct)",
      ehash: "b".repeat(64),
      esize: 3,
      // 故意塞一个 path：模式 B 下**必须**被丢掉（服务端不该有这个字段）。
      path: "不该出现的明文路径.md",
    });

    const body = (await (await call(world, `/v1/tree?nb=${notebook.id}`, { headers: auth(alice.token) })).json()) as {
      files: { did: string; path?: string; ehash?: string }[];
    };
    expect(body.files[0]!.path).toBeUndefined();
    expect(body.files[0]!.ehash).toBe("b".repeat(64));
  });

  it("`_design` / `_local` / `syncinfo` **不进树**（它们不是笔记）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const docs = world.fake.databases.get(notebook.dbName)!;
    docs.set("_design/opennote", { _id: "_design/opennote", _rev: "1-d" });
    docs.set("_local/device-abc", { _id: "_local/device-abc", _rev: "1-l" });
    docs.set("syncinfo", { _id: "syncinfo", _rev: "1-s", protocolVersion: 1, cryptoMode: "none" });
    const realDid = idForPath("a.md");
    docs.set(realDid, { _id: realDid, _rev: "1-r", path: "a.md", hash: "a".repeat(64) });

    const body = (await (await call(world, `/v1/tree?nb=${notebook.id}`, { headers: auth(alice.token) })).json()) as { files: { did: string }[] };
    expect(body.files.map((entry) => entry.did)).toEqual([realDid]);
  });
});

describe("GET /v1/changes 游标过期", () => {
  it("游标过期（上游认不出 since）⇒ `/v1/changes` 回 200 + `resync: true`，游标为 null", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);

    const response = await call(world, `/v1/changes?nb=${notebook.id}&since=expired-cursor`, { headers: auth(alice.token) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ cursor: null, resync: true, changes: [] });
  });
});

describe("★ 单条文件接口与批量接口同强度校验（保留 id / 坏 path）", () => {
  const HASH = "a".repeat(64);

  it("保留 id 与形状不对的 did 在 GET/PUT/DELETE 上一律 400，且不转发给 CouchDB", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);

    for (const method of ["GET", "PUT", "DELETE"] as const) {
      for (const did of ["_local/device-abc", "_design/opennote", "syncinfo", "plain-id", "f:bad!"]) {
        const response = await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(did)}`, {
          method,
          headers: auth(alice.token),
          ...(method === "PUT" ? { body: "x" } : {}),
        });
        expect(response.status).toBe(400);
        expect(((await response.json()) as { code: string }).code).toBe("bad-request");
      }
    }
    // `_local/*` 是别的设备的检查点，`syncinfo` 是协议元数据：单条接口不该把它们转发给 CouchDB。
    expect(world.fake.calls.filter((entry) => entry.includes("_local") || entry.includes("syncinfo") || entry.includes("_design"))).toEqual([]);
  });

  it("明文 path 超长、含控制字符、绝对路径、越界、NTFS 冒号、空串 → 400", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const invalid = [
      "a".repeat(MAX_DOC_PATH_LENGTH + 1),
      `a${String.fromCharCode(1)}b.md`,
      "/abs/x.md",
      "../x.md",
      "a.md:secret",
      "",
    ];

    for (const path of invalid) {
      const response = await call(world, `/v1/file?nb=${notebook.id}&did=f:bad&path=${encodeURIComponent(path)}`, {
        method: "PUT",
        headers: auth(alice.token),
        body: "x",
      });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { code: string }).code).toBe("bad-request");
    }
  });

  it("已存在的坏 path 文档被跳过，`/v1/tree` 仍然 200（一条坏数据不拖垮整本笔记本）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const docs = world.fake.databases.get(notebook.dbName)!;
    docs.set("f:long", { _id: "f:long", _rev: "1-a", path: "a".repeat(MAX_DOC_PATH_LENGTH + 1), hash: HASH });
    docs.set("f:ctrl", { _id: "f:ctrl", _rev: "1-b", path: `a${String.fromCharCode(1)}b.md`, hash: HASH });
    docs.set("f:dotdot", { _id: "f:dotdot", _rev: "1-c", path: "../x.md", hash: HASH });
    const okDid = idForPath("notes/ok.md");
    docs.set(okDid, { _id: okDid, _rev: "1-d", path: "notes/ok.md", hash: HASH });

    const response = await call(world, `/v1/tree?nb=${notebook.id}`, { headers: auth(alice.token) });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { files: { did: string; path?: string }[] };
    expect(body.files.map((entry) => entry.did)).toEqual([okDid]);
    expect(body.files[0]!.path).toBe("notes/ok.md");
  });

  it("已存在的坏 path 文档被跳过，`/v1/changes` 仍然 200 且游标正常返回", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const docs = world.fake.databases.get(notebook.dbName)!;
    docs.set("f:long", { _id: "f:long", _rev: "1-a", path: "a".repeat(MAX_DOC_PATH_LENGTH + 1), hash: HASH });
    docs.set("f:ctrl", { _id: "f:ctrl", _rev: "1-b", path: `a${String.fromCharCode(1)}b.md`, hash: HASH });
    const okDid = idForPath("notes/ok.md");
    docs.set(okDid, { _id: okDid, _rev: "1-d", path: "notes/ok.md", hash: HASH });

    const response = await call(world, `/v1/changes?nb=${notebook.id}`, { headers: auth(alice.token) });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      cursor: string;
      changes: { did: string; op: string; path?: string; hash?: string }[];
    };
    expect(body.cursor).toBeTruthy();
    expect(body.changes).toEqual([{ did: okDid, op: "update", path: "notes/ok.md", hash: HASH }]);
  });

  it("已存在的坏 ehash 文档被跳过，`/v1/changes` 仍然 200、游标正常返回，删除仍放行", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id, "加密", "user-key");
    const docs = world.fake.databases.get(notebook.dbName)!;
    const validDid = `h:${"a".repeat(32)}`;
    const validEhash = "b".repeat(64);
    docs.set(`h:${"c".repeat(32)}`, { _id: `h:${"c".repeat(32)}`, _rev: "1-a", ehash: "f".repeat(63), esize: 1 });
    docs.set(validDid, { _id: validDid, _rev: "1-b", ehash: validEhash, esize: 2 });
    docs.set(`h:${"d".repeat(32)}`, { _id: `h:${"d".repeat(32)}`, _rev: "1-c", ehash: "not-a-content-id", _deleted: true, esize: 3 });

    const response = await call(world, `/v1/changes?nb=${notebook.id}`, { headers: auth(alice.token) });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      cursor: string;
      changes: { did: string; op: string; ehash?: string }[];
    };
    expect(body.cursor).toBeTruthy();
    expect(body.changes).toEqual([
      { did: validDid, op: "update", ehash: validEhash },
      { did: `h:${"d".repeat(32)}`, op: "delete" },
    ]);
  });
});

describe("★ 投影历史文档：did 必须与 path 对应", () => {
  const HASH = "a".repeat(64);

  it("`/v1/tree` 跳过不对应条目，合法明文与 NFC/NFD 等价条目仍返回", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const docs = world.fake.databases.get(notebook.dbName)!;
    const mismatchDid = idForPath("notes/a.md");
    const validPath = "notes/ok.md";
    const validDid = idForPath(validPath);
    const nfc = "notes/\u00e9.md";
    const nfd = "notes/e\u0301.md";
    const normalizedDid = idForPath(nfc);
    expect(nfd).not.toBe(nfc);
    expect(idForPath(nfd)).toBe(normalizedDid);

    docs.set(mismatchDid, { _id: mismatchDid, _rev: "1-a", path: "notes/b.md", hash: HASH });
    docs.set(validDid, { _id: validDid, _rev: "1-b", path: validPath, hash: HASH });
    docs.set(normalizedDid, { _id: normalizedDid, _rev: "1-c", path: nfd, hash: HASH });

    const response = await call(world, `/v1/tree?nb=${notebook.id}`, { headers: auth(alice.token) });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { files: { did: string; path?: string }[] };
    expect(body.files.map((entry) => entry.did).sort()).toEqual([validDid, normalizedDid].sort());
    expect(body.files.find((entry) => entry.did === normalizedDid)?.path).toBe(nfd);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("did 与 path 不对应"),
      expect.objectContaining({ did: mismatchDid, path: "notes/b.md", rev: "1-a" }),
    );
  });

  it("`/v1/tree` 第一页全被过滤时，`nextStartKey` 仍按原始行推进", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const docs = world.fake.databases.get(notebook.dbName)!;
    const mismatchDid = idForPath("a.md");
    const validPath = "b.md";
    const validDid = idForPath(validPath);
    docs.set(mismatchDid, { _id: mismatchDid, _rev: "1-a", path: "z.md", hash: HASH });
    docs.set(validDid, { _id: validDid, _rev: "1-b", path: validPath, hash: HASH });

    const first = await call(world, `/v1/tree?nb=${notebook.id}&limit=1`, { headers: auth(alice.token) });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { files: { did: string }[]; truncated: boolean; nextStartKey?: string };
    expect(firstBody.files).toEqual([]);
    expect(firstBody.truncated).toBe(true);
    expect(firstBody.nextStartKey).toBe(mismatchDid);

    const second = await call(
      world,
      `/v1/tree?nb=${notebook.id}&limit=10&startkey=${encodeURIComponent(mismatchDid)}`,
      { headers: auth(alice.token) },
    );
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as { files: { did: string }[]; truncated: boolean };
    expect(secondBody.files.map((entry) => entry.did)).toEqual([validDid]);
    expect(secondBody.truncated).toBe(false);
  });

  it("`/v1/changes` 不返回不对应条目，过滤后游标继续前进", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const firstPath = "notes/a.md";
    const firstDid = idForPath(firstPath);
    const secondPath = "notes/b.md";
    const secondDid = idForPath(secondPath);
    const mismatchDid = idForPath("notes/c.md");

    expect(
      (
        await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(firstDid)}&path=${encodeURIComponent(firstPath)}`, {
          method: "PUT",
          headers: { ...auth(alice.token), "x-opennote-hash": hashOf("a") },
          body: "a",
        })
      ).status,
    ).toBe(201);
    world.fake.databases.get(notebook.dbName)!.set(mismatchDid, {
      _id: mismatchDid,
      _rev: "mismatch-rev",
      path: "notes/wrong.md",
      hash: HASH,
    });

    const first = await call(world, `/v1/changes?nb=${notebook.id}`, { headers: auth(alice.token) });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      cursor: string;
      changes: { did: string; op: string; path?: string; hash?: string }[];
    };
    expect(firstBody.cursor).toBeTruthy();
    expect(firstBody.changes).toEqual([{ did: firstDid, op: "update", path: firstPath, hash: hashOf("a") }]);

    expect(
      (
        await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(secondDid)}&path=${encodeURIComponent(secondPath)}`, {
          method: "PUT",
          headers: { ...auth(alice.token), "x-opennote-hash": hashOf("b") },
          body: "b",
        })
      ).status,
    ).toBe(201);
    const second = await call(world, `/v1/changes?nb=${notebook.id}`, { headers: auth(alice.token) });
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as {
      cursor: string;
      changes: { did: string; op: string; path?: string; hash?: string }[];
    };
    expect(secondBody.cursor).not.toBe(firstBody.cursor);
    expect(secondBody.changes.map((entry) => entry.did).sort()).toEqual([firstDid, secondDid].sort());
    expect(secondBody.changes.some((entry) => entry.did === mismatchDid)).toBe(false);
  });
});

describe("§6.4 规则 1 · `truncated` 如实上报（「禁止推断删除」的开关）", () => {
  it("取满一页时 `truncated` 为真", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const docs = world.fake.databases.get(notebook.dbName)!;
    for (let index = 0; index < 3; index += 1) {
      const path = `n${index}.md`;
      const did = idForPath(path);
      docs.set(did, { _id: did, _rev: `${index + 1}-a`, path, hash: "a".repeat(64) });
    }
    const body = (await (await call(world, `/v1/tree?nb=${notebook.id}&limit=2`, { headers: auth(alice.token) })).json()) as {
      truncated: boolean;
      files: unknown[];
    };
    expect(body.files).toHaveLength(2);
    expect(body.truncated).toBe(true);
  });

  it("取得完时 `truncated` 为假", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const did = idForPath("a.md");
    world.fake.databases.get(notebook.dbName)!.set(did, { _id: did, _rev: "1-a", path: "a.md", hash: "a".repeat(64) });
    const body = (await (await call(world, `/v1/tree?nb=${notebook.id}&limit=50`, { headers: auth(alice.token) })).json()) as { truncated: boolean };
    expect(body.truncated).toBe(false);
  });
});


  it("★ `startkey` 翻页要**真的前进**：第二页不是第一页的复制", async () => {
    /*
     * 这条是被一次**误诊**逼出来的：排查时用 `startKey`（驼峰）调接口，
     * 服务端读的是 `startkey`（全小写），于是第二页和第一页一模一样，
     * 看起来像「分页坏了」。实际是参数名不匹配。
     *
     * 但误诊本身暴露了一个真风险：**没有用例锁住这件事**。
     * 笔记本超过客户端一次取的量（1000 篇）时，翻页是唯一的取全手段；
     * 一旦它悄悄退化成「重复第一页」，客户端会以为远端只有一页 ——
     * 而那会让「远端删了它」的判断落在成千上百篇上。
     */
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const docs = world.fake.databases.get(notebook.dbName)!;
    for (let index = 0; index < 5; index += 1) {
      const path = `n${index}.md`;
      const did = idForPath(path);
      docs.set(did, { _id: did, _rev: `${index + 1}-a`, path, hash: "a".repeat(64) });
    }

    const first = (await (await call(world, `/v1/tree?nb=${notebook.id}&limit=2`, { headers: auth(alice.token) })).json()) as {
      files: { did: string }[];
      truncated: boolean;
    };
    expect(first.files).toHaveLength(2);
    expect(first.truncated).toBe(true);

    const cursor = first.files[first.files.length - 1]!.did;
    const second = (await (
      await call(world, `/v1/tree?nb=${notebook.id}&limit=2&startkey=${encodeURIComponent(cursor)}`, { headers: auth(alice.token) })
    ).json()) as { files: { did: string }[]; truncated: boolean };

    // ★ 关键：第二页的第一条绝不能是上一页的最后一条（否则就是原地打转）。
    expect(second.files[0]!.did).not.toBe(cursor);
    // 服务端靠 skip=1 把边界那一行排掉，所以这里应当正好从**下一条**开始。
    expect(second.files[0]!.did).toBe(idForPath("n2.md"));
    expect(second.files.map((entry) => entry.did)).not.toEqual(first.files.map((entry) => entry.did));

    // 三页拼起来正好是全部 5 条，不重不漏。
    const third = (await (
      await call(world, `/v1/tree?nb=${notebook.id}&limit=2&startkey=${encodeURIComponent(second.files[second.files.length - 1]!.did)}`, {
        headers: auth(alice.token),
      })
    ).json()) as { files: { did: string }[]; truncated: boolean };
    const all = [...first.files, ...second.files, ...third.files].map((entry) => entry.did);
    expect(new Set(all).size).toBe(5);
    expect(third.truncated).toBe(false);
  });
describe("§4.7 设计点 7 · 正文走原始字节", () => {
  it("GET /v1/file 返回字节与内容标识头", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const payload = new TextEncoder().encode("# 你好 📓");
    const docs = world.fake.databases.get(notebook.dbName)!;
    docs.set("f:a", { _id: "f:a", _rev: "1-a", path: "a.md", hash: "h".repeat(64) });
    // 假 CouchDB 的附件读取：`getAttachment` 走 `{db}/{id}/blob`，为它补一个最小实现。
    const original = world.fake.fetchImpl;
    world.fake.fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname.endsWith("/blob")) {
        return new Response(payload, { status: 200, headers: { "content-type": "application/octet-stream" } });
      }
      return original(input, init);
    }) as unknown as typeof fetch;
    const client = couchClient(world.fake);

    const app = new Hono();
    app.route(
      "/v1",
      createV1Routes({
        accounts: world.accounts,
        notebooks: world.notebooks,
        config: world.config,
        couch: client,
        couchAdmin: client,
      }),
    );
    const response = await app.request(`http://localhost/v1/file?nb=${notebook.id}&did=f:a`, { headers: auth(alice.token) });
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(payload);
    expect(response.headers.get("x-opennote-hash")).toBe("h".repeat(64));
    expect(response.headers.get("x-opennote-rev")).toBe("1-a");
  });
});

describe("★ 正文、hash 与 rev 必须来自同一个 revision", () => {
  const DID = "f:concurrent";

  async function writeNewRevision(world: World, notebookDbName: string, baseRev: string, text: string): Promise<string> {
    const bytes = new TextEncoder().encode(text);
    const result = await world.couch.putDoc(
      notebookDbName,
      {
        _id: DID,
        hash: hashOf(bytes),
        size: bytes.byteLength,
        _attachments: { blob: { data: Buffer.from(bytes).toString("base64") } },
      },
      { baseRev },
    );
    if ("conflict" in result) throw new Error("并发写入夹具撞上了 CAS 冲突");
    return result.rev;
  }

  it("GET /v1/file 在两次 CouchDB 调用之间发生写入时，仍完整返回旧 revision", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const first = await putTextVersion(world, notebook.id, alice.token, DID, "version one");
    const second = await putTextVersion(world, notebook.id, alice.token, DID, "version two", first.hash);
    let fired = false;
    world.fake.beforeAttachmentGet = async ({ dbName, docId, rev }) => {
      if (fired || dbName !== notebook.dbName || docId !== DID || rev !== second.rev) return;
      fired = true;
      world.fake.beforeAttachmentGet = null;
      await writeNewRevision(world, notebook.dbName, second.rev, "concurrent version three");
    };

    const response = await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(DID)}`, { headers: auth(alice.token) });
    expect(fired).toBe(true);
    expect(response.status).toBe(200);
    expect(new TextDecoder().decode(await response.arrayBuffer())).toBe("version two");
    expect(response.headers.get("x-opennote-hash")).toBe(second.hash);
    expect(response.headers.get("x-opennote-rev")).toBe(second.rev);
    expect(world.fake.databases.get(notebook.dbName)!.get(DID)!._rev).not.toBe(second.rev);
  });

  it("POST /v1/files 的每条 data/hash/rev 也来自同一个 revision", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const first = await putTextVersion(world, notebook.id, alice.token, DID, "batch version one");
    const second = await putTextVersion(world, notebook.id, alice.token, DID, "batch version two", first.hash);
    let fired = false;
    world.fake.beforeAttachmentGet = async ({ dbName, docId, rev }) => {
      if (fired || dbName !== notebook.dbName || docId !== DID || rev !== second.rev) return;
      fired = true;
      world.fake.beforeAttachmentGet = null;
      await writeNewRevision(world, notebook.dbName, second.rev, "batch concurrent version three");
    };

    const response = await call(world, `/v1/files?nb=${notebook.id}`, {
      method: "POST",
      headers: { ...auth(alice.token), "content-type": "application/json" },
      body: JSON.stringify({ dids: [DID] }),
    });
    expect(fired).toBe(true);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { files: { did: string; hash: string; rev: string; data: string }[] };
    expect(body.files).toEqual([
      { did: DID, hash: second.hash, rev: second.rev, data: Buffer.from("batch version two").toString("base64") },
    ]);
  });

  it("固定 revision 的附件已不可取时返回 404，绝不回退到当前 revision", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const first = await putTextVersion(world, notebook.id, alice.token, DID, "compacted one");
    const second = await putTextVersion(world, notebook.id, alice.token, DID, "compacted two", first.hash);
    world.fake.beforeAttachmentGet = async ({ dbName, docId, rev }) => {
      if (dbName !== notebook.dbName || docId !== DID || rev !== second.rev) return;
      world.fake.beforeAttachmentGet = null;
      await writeNewRevision(world, notebook.dbName, second.rev, "compacted three");
      world.fake.attachmentRevisions.get(`${notebook.dbName}/${DID}/blob`)?.delete(second.rev);
    };

    const response = await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(DID)}`, { headers: auth(alice.token) });
    expect(response.status).toBe(404);
    expect(((await response.json()) as { code: string }).code).toBe("not-found");
  });
});

describe("§4.7 设计点 3 · `If-Match` 语义", () => {
  it("对不上 → 409 + **当前值**（客户端要靠它做三方 diff）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    world.fake.databases.get(notebook.dbName)!.set("f:a", { _id: "f:a", _rev: "2-live", path: "a.md", hash: "L".repeat(64) });

    const response = await call(world, `/v1/file?nb=${notebook.id}&did=f:a`, {
      method: "PUT",
      headers: { ...auth(alice.token), "if-match": "S".repeat(64) },
      body: "new content",
    });
    expect(response.status).toBe(409);
    const body = (await response.json()) as { code: string; current: { hash: string; rev: string } };
    expect(body.code).toBe("conflict");
    expect(body.current.hash).toBe("L".repeat(64));
    expect(body.current.rev).toBe("2-live");
  });

  it("缺省 `If-Match` 只允许**新建**：远端已有这一条 → 409", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    world.fake.databases.get(notebook.dbName)!.set("f:a", { _id: "f:a", _rev: "1-a", path: "a.md", hash: "L".repeat(64) });
    const response = await call(world, `/v1/file?nb=${notebook.id}&did=f:a`, { method: "PUT", headers: auth(alice.token), body: "x" });
    expect(response.status).toBe(409);
  });

  it("文档不存在时带任意 `If-Match` → 409 + `current: null`，且**不创建** CouchDB 文档", async () => {
    for (const cryptoMode of ["none", "user-key"] as const) {
      const world = makeWorld();
      const alice = world.account();
      const notebook = world.notebook(alice.id, cryptoMode === "none" ? "笔记本" : "加密", cryptoMode);
      const did = cryptoMode === "none" ? idForPath("deleted.md") : `h:${"a".repeat(32)}`;
      const docs = world.fake.databases.get(notebook.dbName)!;
      let writes = 0;
      world.fake.beforePutDoc = () => {
        writes += 1;
      };

      const response = await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(did)}`, {
        method: "PUT",
        headers: {
          ...auth(alice.token),
          "if-match": "d".repeat(64),
          "x-opennote-hash": cryptoMode === "none" ? hashOf("must not be written") : "e".repeat(64),
        },
        body: "must not be written",
      });

      expect(response.status, cryptoMode).toBe(409);
      const body = (await response.json()) as { code: string; current: unknown };
      expect(body.code).toBe("conflict");
      expect(body.current).toBeNull();
      expect(writes, cryptoMode).toBe(0);
      expect(docs.size, cryptoMode).toBe(0);
    }
  });

  it("超过上限 → 413（受边缘 30s 写超时约束的那个上限）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const response = await call(world, `/v1/file?nb=${notebook.id}&did=f:big`, {
      method: "PUT",
      headers: auth(alice.token),
      body: new Uint8Array(world.config.maxFileBytes + 1),
    });
    expect(response.status).toBe(413);
  });
});

describe("★ 写一条笔记：内容标识必须**落库**（这里曾经有一个真 bug）", () => {
  /*
   * 这一组是补上的。在它之前，**所有**用例都只做过「写元数据 / 列空树」，
   * 从来没有真的往库里写过一条笔记 —— 于是这个 bug 一直没有被发现：
   *
   *   `PUT /v1/file` 把 `If-Match` 当成了「我这次写的是什么」，
   *   而 `If-Match` 的语义是「我以为远端现在是哪一版」。新建时 `If-Match` 缺省，
   *   于是**没有任何地方能拿到这一版的 hash**，写进去的文档根本没有内容标识。
   *
   * 必然的后果有两个，都很隐蔽：
   *   1. `/v1/tree` 里那一条过不了契约（`treeEntrySchema` 要求 hash 或 ehash）
   *      → 整个列树 500，而症状看起来像「服务端坏了」；
   *   2. 下一次 CAS 永远对不上 → 症状是「同步永远在冲突」。
   *
   * 修法：新增 `X-Opennote-Hash` 头带**这一版**的标识；`If-Match` 回归纯 CAS 语义。
   */
  it("★ 新建时可带 `X-Opennote-Hash`，并且它真的落进了文档（列树能读到）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const path = "notes/a.md";
    const did = idForPath(path);
    const text = "# 第一条笔记";
    const HASH = hashOf(text);

    const created = await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(did)}&path=${encodeURIComponent(path)}`, {
      method: "PUT",
      headers: { ...auth(alice.token), "x-opennote-hash": HASH },
      body: text,
    });
    expect(created.status).toBe(201);
    // 响应里回**这一版**的标识与 rev（客户端据此更新基线）。
    const body = (await created.json()) as { hash?: string; rev?: string };
    expect(body.hash).toBe(HASH);
    expect(body.rev).toBeTruthy();

    // ★ 关键：列树能读到它，且**过契约**（`treeResponseSchema` 在这里会校验）。
    const tree = await call(world, `/v1/tree?nb=${notebook.id}`, { headers: auth(alice.token) });
    expect(tree.status).toBe(200);
    const listed = (await tree.json()) as { files: { did: string; hash?: string; path?: string }[] };
    expect(listed.files).toHaveLength(1);
    expect(listed.files[0]!.did).toBe(did);
    expect(listed.files[0]!.hash).toBe(HASH);
    expect(listed.files[0]!.path).toBe(path);
  });

  it("模式 A 允许省略那个头（明文正文在我们手里 ⇒ 服务端算 `sha256` 兜底，值必然一致）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const path = "b.md";
    const created = await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(idForPath(path))}&path=${encodeURIComponent(path)}`, {
      method: "PUT",
      headers: auth(alice.token),
      body: "abc",
    });
    const body = (await created.json()) as { hash?: string };
    // `sha256("abc")` 是固定值 —— 这就是「服务端算的与客户端算的一致」的具体形式。
    expect(body.hash).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("★ 模式 B（E2EE）**必须**带那个头 —— 服务端算不出 `ehash`（红线 3）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id, "加密", "user-key");
    const response = await call(world, `/v1/file?nb=${notebook.id}&did=h:${"a".repeat(32)}`, {
      method: "PUT",
      headers: auth(alice.token),
      body: "ciphertext",
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("X-Opennote-Hash");
    // 而且**没有**写进去（否则会留下一条没有标识的坏文档）。
    expect(world.fake.databases.get(notebook.dbName)!.size).toBe(0);
  });

  it("★ 模式 B（E2EE）的 ehash 不是 64 位小写十六进制 → 400，且不产生新 revision", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id, "加密", "user-key");
    const did = `h:${"a".repeat(32)}`;
    const oldEhash = "c".repeat(64);
    const docs = world.fake.databases.get(notebook.dbName)!;
    docs.set(did, { _id: did, _rev: "1-a", ehash: oldEhash, esize: 10 });

    const response = await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(did)}`, {
      method: "PUT",
      headers: { ...auth(alice.token), "if-match": oldEhash, "x-opennote-hash": "C".repeat(64) },
      body: "ciphertext",
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string; code: string };
    expect(body.code).toBe("bad-request");
    expect(body.error).toContain("64 位小写十六进制");
    expect(docs.get(did)).toMatchObject({ _rev: "1-a", ehash: oldEhash, esize: 10 });
  });

  it("★ 合法的 ehash 加密写入仍能在 tree 与 changes 中读出", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id, "加密", "user-key");
    const did = `h:${"a".repeat(32)}`;
    const ehash = "c".repeat(64);
    const created = await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(did)}`, {
      method: "PUT",
      headers: { ...auth(alice.token), "x-opennote-hash": ehash },
      body: "ciphertext",
    });
    expect(created.status).toBe(201);

    const tree = await call(world, `/v1/tree?nb=${notebook.id}`, { headers: auth(alice.token) });
    expect(tree.status).toBe(200);
    const treeBody = (await tree.json()) as { files: { did: string; ehash?: string }[] };
    expect(treeBody.files).toHaveLength(1);
    expect(treeBody.files[0]).toMatchObject({ did, ehash });

    const changes = await call(world, `/v1/changes?nb=${notebook.id}`, { headers: auth(alice.token) });
    expect(changes.status).toBe(200);
    expect(((await changes.json()) as { changes: { did: string; op: string; ehash?: string }[] }).changes).toEqual([
      { did, op: "update", ehash },
    ]);
  });

  it("改一条：`If-Match` = 我以为的当前值；对得上就 200，且新标识被写进去", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const path = "c.md";
    const did = idForPath(path);
    const HASH = hashOf("v1");
    const HASH2 = hashOf("v2");

    await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(did)}&path=${encodeURIComponent(path)}`, {
      method: "PUT",
      headers: { ...auth(alice.token), "x-opennote-hash": HASH },
      body: "v1",
    });
    const updated = await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(did)}&path=${encodeURIComponent(path)}`, {
      method: "PUT",
      headers: { ...auth(alice.token), "if-match": HASH, "x-opennote-hash": HASH2 },
      body: "v2",
    });
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as { hash: string }).hash).toBe(HASH2);

    // 列树读到的是**新**标识。
    const listed = (await (await call(world, `/v1/tree?nb=${notebook.id}`, { headers: auth(alice.token) })).json()) as {
      files: { hash?: string }[];
    };
    expect(listed.files[0]!.hash).toBe(HASH2);
  });

  it("改一条但 `If-Match` 对不上 → 409 + **当前值**（客户端要做三方 diff）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const path = "d.md";
    const did = idForPath(path);
    const HASH = hashOf("v1");
    await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(did)}&path=${encodeURIComponent(path)}`, {
      method: "PUT",
      headers: { ...auth(alice.token), "x-opennote-hash": HASH },
      body: "v1",
    });
    const conflict = await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(did)}&path=${encodeURIComponent(path)}`, {
      method: "PUT",
      headers: { ...auth(alice.token), "if-match": "c".repeat(64), "x-opennote-hash": hashOf("v2") },
      body: "v2",
    });
    expect(conflict.status).toBe(409);
    const body = (await conflict.json()) as { current: { hash: string } };
    expect(body.current.hash).toBe(HASH);
  });

  it("★ 读回来：字节与写进去的**逐字节相同**，且响应头带 hash/rev", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const payload = new TextEncoder().encode("# 中文 📓 与 CRLF 行尾" + String.fromCharCode(13) + String.fromCharCode(10) + "第二行");
    const path = "e.md";
    const did = idForPath(path);
    const HASH = hashOf(payload);
    await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(did)}&path=${encodeURIComponent(path)}`, {
      method: "PUT",
      headers: { ...auth(alice.token), "x-opennote-hash": HASH },
      body: payload,
    });

    // 假 CouchDB 的附件读取：为它补一个最小实现（真实 CouchDB 走 `/{db}/{id}/blob`）。
    const original = world.fake.fetchImpl;
    world.fake.fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname.endsWith("/blob") && (init?.method ?? "GET") === "GET") {
        return new Response(payload, { status: 200 });
      }
      return original(input, init);
    }) as unknown as typeof fetch;

    const client = couchClient(world.fake);
    const app = new Hono();
    app.route(
      "/v1",
      createV1Routes({
        accounts: world.accounts,
        notebooks: world.notebooks,
        config: world.config,
        couch: client,
        couchAdmin: client,
      }),
    );
    const response = await app.request(`http://localhost/v1/file?nb=${notebook.id}&did=${encodeURIComponent(did)}`, { headers: auth(alice.token) });
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(payload);
    expect(response.headers.get("x-opennote-hash")).toBe(HASH);
    expect(response.headers.get("x-opennote-rev")).toBeTruthy();
  });

  it("列树里的每一条都能过契约（`treeEntrySchema` 要求 hash 或 ehash）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    // 塞几条形状不同的：明文、密文、以及一条坏的（既无 hash 也无 ehash）。
    const docs = world.fake.databases.get(notebook.dbName)!;
    const okDid = idForPath("a.md");
    const badDid = idForPath("bad.md");
    docs.set(okDid, { _id: okDid, _rev: "1-a", path: "a.md", hash: hashOf("a"), size: 1 });
    docs.set(`h:${"a".repeat(32)}`, { _id: `h:${"a".repeat(32)}`, _rev: "1-b", ehash: "e".repeat(64), esize: 2 });
    docs.set(badDid, { _id: badDid, _rev: "1-c", path: "bad.md" });
    docs.set("syncinfo", { _id: "syncinfo", _rev: "1-d", protocolVersion: 1 });

    const response = await call(world, `/v1/tree?nb=${notebook.id}`, { headers: auth(alice.token) });
    // 一条坏的**不该让整个列树 500** —— 那样一个损坏的文档就会让这个笔记本再也同步不了。
    expect(response.status).toBe(200);
    const listed = (await response.json()) as { files: { did: string }[] };
    expect(listed.files.map((entry) => entry.did).sort()).toEqual([okDid, `h:${"a".repeat(32)}`].sort());
  });
});

describe("★ 明文写入：正文、内容标识与 did/path 必须一致", () => {
  it("`X-Opennote-Hash` 与正文不符 → 400，CouchDB 不产生新 revision", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const docs = world.fake.databases.get(notebook.dbName)!;
    const oldHash = hashOf("old");
    docs.set("f:a", { _id: "f:a", _rev: "1-a", hash: oldHash, size: 3 });

    const response = await call(world, `/v1/file?nb=${notebook.id}&did=f:a`, {
      method: "PUT",
      headers: { ...auth(alice.token), "if-match": oldHash, "x-opennote-hash": hashOf("not-the-body") },
      body: "new",
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { code: string }).code).toBe("bad-request");
    expect(docs.get("f:a")).toMatchObject({ _rev: "1-a", hash: oldHash, size: 3 });
  });

  it("`did != idForPath(path)` → 400，且不落库", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);

    const response = await call(
      world,
      `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(idForPath("notes/a.md"))}&path=${encodeURIComponent("notes/b.md")}`,
      { method: "PUT", headers: auth(alice.token), body: "x" },
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string; code: string };
    expect(body.code).toBe("bad-request");
    expect(body.error).toContain("did 与 path 不对应");
    expect(world.fake.databases.get(notebook.dbName)!.size).toBe(0);
  });

  it("NFC/NFD 等价的 path 指向同一个 did，仍可正常写入", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const nfc = "notes/é.md";
    const nfd = "notes/é.md";
    const text = "同一篇笔记";
    expect(nfd).not.toBe(nfc);
    expect(idForPath(nfd)).toBe(idForPath(nfc));

    const response = await call(
      world,
      `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(idForPath(nfc))}&path=${encodeURIComponent(nfd)}`,
      { method: "PUT", headers: { ...auth(alice.token), "x-opennote-hash": hashOf(text) }, body: text },
    );
    expect(response.status).toBe(201);
  });

  it("模式 B（E2EE）不重算 hash、不校验也不写入明文 path", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id, "加密", "user-key");
    const did = `h:${"a".repeat(32)}`;
    const ehash = "c".repeat(64);
    const response = await call(
      world,
      `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(did)}&path=${encodeURIComponent("not/for/the/server.md")}`,
      { method: "PUT", headers: { ...auth(alice.token), "x-opennote-hash": ehash }, body: "ciphertext" },
    );
    expect(response.status).toBe(201);
    expect(((await response.json()) as { ehash: string }).ehash).toBe(ehash);
    const stored = world.fake.databases.get(notebook.dbName)!.get(did)!;
    expect(stored).toMatchObject({ ehash });
    expect(stored.path).toBeUndefined();
    expect(stored.hash).toBeUndefined();
  });
});

describe("§6.4 规则 3 · 删除是**逻辑删除**（留墓碑）", () => {
  it("DELETE 之后文档变成墓碑（`_deleted: true`），不是消失", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const docs = world.fake.databases.get(notebook.dbName)!;
    docs.set("f:a", { _id: "f:a", _rev: "1-a", path: "a.md", hash: "h".repeat(64) });

    const response = await call(world, `/v1/file?nb=${notebook.id}&did=f:a`, { method: "DELETE", headers: auth(alice.token) });
    expect(response.status).toBe(204);
    // 墓碑留着（丢掉一个 delete 会让文件在另一端复活）。
    expect(docs.get("f:a")?._deleted).toBe(true);
  });

  it("删一条不存在的 → 410（已经没了，不是成功也不是冲突）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const response = await call(world, `/v1/file?nb=${notebook.id}&did=f:nope`, { method: "DELETE", headers: auth(alice.token) });
    expect(response.status).toBe(410);
  });
});

describe("§3.7 · 检查点写进 `_local/device-<deviceId>`", () => {
  it("写入成功，且落在 `_local/` 下（不参与复制、不进 `_changes`）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const deviceId = alice.deviceId;

    const response = await call(world, `/v1/checkpoint?nb=${notebook.id}`, {
      method: "PUT",
      headers: { ...auth(alice.token), "content-type": "application/json" },
      body: JSON.stringify({ deviceId, cursor: "7-g1AAAA" }),
    });
    expect(response.status).toBe(204);
    const stored = world.fake.databases.get(notebook.dbName)!.get(`_local/device-${deviceId}`);
    expect(stored).toMatchObject({ cursor: "7-g1AAAA", deviceId });
  });

  it("`deviceId` 形状不对 → 400（它要进文档 id，不能任意）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const response = await call(world, `/v1/checkpoint?nb=${notebook.id}`, {
      method: "PUT",
      headers: { ...auth(alice.token), "content-type": "application/json" },
      body: JSON.stringify({ deviceId: "../evil", cursor: "1" }),
    });
    expect(response.status).toBe(400);
  });

  it("viewer 可以用自己会话的 deviceId 写检查点", async () => {
    const world = makeWorld();
    const alice = world.account();
    const bob = world.account();
    const notebook = world.notebook(alice.id);
    world.notebooks.createInvite({ codeHash: "viewer-checkpoint", notebookId: notebook.id, role: "viewer", createdBy: alice.id });
    world.notebooks.joinByInvite("viewer-checkpoint", bob.id);

    const response = await call(world, `/v1/checkpoint?nb=${notebook.id}`, {
      method: "PUT",
      headers: { ...auth(bob.token), "content-type": "application/json" },
      body: JSON.stringify({ deviceId: bob.deviceId, cursor: "9-viewer" }),
    });
    expect(response.status).toBe(204);
    expect(world.fake.databases.get(notebook.dbName)!.get(`_local/device-${bob.deviceId}`)).toMatchObject({
      cursor: "9-viewer",
      deviceId: bob.deviceId,
    });
    expect(world.notebooks.listDevices(bob.id)).toMatchObject([{ deviceId: bob.deviceId }]);
    expect(world.notebooks.listDevices(alice.id)).toEqual([]);
  });

  it("viewer 不能冒用别人的 deviceId，也不能覆盖对方的检查点", async () => {
    const world = makeWorld();
    const alice = world.account();
    const bob = world.account();
    const notebook = world.notebook(alice.id);
    world.notebooks.createInvite({ codeHash: "viewer-spoof", notebookId: notebook.id, role: "viewer", createdBy: alice.id });
    world.notebooks.joinByInvite("viewer-spoof", bob.id);

    const ownerWrite = await call(world, `/v1/checkpoint?nb=${notebook.id}`, {
      method: "PUT",
      headers: { ...auth(alice.token), "content-type": "application/json" },
      body: JSON.stringify({ deviceId: alice.deviceId, cursor: "4-owner" }),
    });
    expect(ownerWrite.status).toBe(204);

    const spoof = await call(world, `/v1/checkpoint?nb=${notebook.id}`, {
      method: "PUT",
      headers: { ...auth(bob.token), "content-type": "application/json" },
      body: JSON.stringify({ deviceId: alice.deviceId, cursor: "9-spoofed" }),
    });
    expect(spoof.status).toBe(403);
    expect(world.fake.databases.get(notebook.dbName)!.get(`_local/device-${alice.deviceId}`)).toMatchObject({
      cursor: "4-owner",
      deviceId: alice.deviceId,
    });
    expect(world.notebooks.listDevices(bob.id)).toEqual([]);
  });

  it("没有 deviceId 的会话不能写检查点", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const panel = world.accounts.createSession({ accountId: alice.id, kind: "panel" });

    const response = await call(world, `/v1/checkpoint?nb=${notebook.id}`, {
      method: "PUT",
      headers: { ...auth(panel.token), "content-type": "application/json" },
      body: JSON.stringify({ deviceId: alice.deviceId, cursor: "3-panel" }),
    });
    expect(response.status).toBe(403);
    expect(world.fake.databases.get(notebook.dbName)!.has(`_local/device-${alice.deviceId}`)).toBe(false);
  });

  it("cursor 不是字符串或超过 1024 字符 → 400，且不写 CouchDB", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const docs = world.fake.databases.get(notebook.dbName)!;

    const bodies = [
      { deviceId: alice.deviceId, cursor: 42 },
      { deviceId: alice.deviceId, cursor: null },
      { deviceId: alice.deviceId },
      { deviceId: alice.deviceId, cursor: "x".repeat(1025) },
    ];
    for (const body of bodies) {
      const response = await call(world, `/v1/checkpoint?nb=${notebook.id}`, {
        method: "PUT",
        headers: { ...auth(alice.token), "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
    }
    expect(docs.has(`_local/device-${alice.deviceId}`)).toBe(false);
    expect(world.notebooks.listDevices(alice.id)).toEqual([]);
  });

  it("未知字段或超长字段 → 400，且不写 CouchDB", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);

    const bodies = [
      { deviceId: alice.deviceId, cursor: "2-extra", extra: "not-allowed" },
      { deviceId: alice.deviceId, cursor: "2-long-name", name: "x".repeat(121) },
    ];
    for (const body of bodies) {
      const response = await call(world, `/v1/checkpoint?nb=${notebook.id}`, {
        method: "PUT",
        headers: { ...auth(alice.token), "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
    }
    expect(world.fake.databases.get(notebook.dbName)!.has(`_local/device-${alice.deviceId}`)).toBe(false);
  });
});

describe("§4.3 · 客户端统计：只记计数", () => {
  it("上报后按天累加（同一天多次上报是相加，不是覆盖）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const payload = (conflicts: number) =>
      JSON.stringify({ notebookId: notebook.id, day: "2026-10-13", conflicts, errors: 0, pushes: 3, pulls: 2, deletes: 1 });

    for (const conflicts of [1, 2]) {
      const response = await call(world, `/v1/stats?nb=${notebook.id}`, {
        method: "POST",
        headers: { ...auth(alice.token), "content-type": "application/json" },
        body: payload(conflicts),
      });
      expect(response.status).toBe(204);
    }
    const stats = world.notebooks.statsFor(alice.id);
    expect(stats).toHaveLength(1);
    // 1 + 2 = 3（累加），pushes 也是 3 + 3 = 6。
    expect(stats[0]).toMatchObject({ day: "2026-10-13", conflicts: 3, pushes: 6, pulls: 4, deletes: 2 });
  });

  it("请求体伪造别的 notebookId 或写不存在的 id → 只记到 `?nb=` 解析出的库", async () => {
    const world = makeWorld();
    const alice = world.account();
    const bob = world.account();
    const aliceNotebook = world.notebook(alice.id);
    const bobNotebook = world.notebook(bob.id);
    const missingNotebookId = "00000000-0000-4000-8000-000000000000";
    const payload = (notebookId: string) =>
      JSON.stringify({ notebookId, day: "2026-10-14", conflicts: 1, errors: 2, pushes: 3, pulls: 4, deletes: 5 });

    for (const forgedId of [aliceNotebook.id, missingNotebookId]) {
      const response = await call(world, `/v1/stats?nb=${bobNotebook.id}`, {
        method: "POST",
        headers: { ...auth(bob.token), "content-type": "application/json" },
        body: payload(forgedId),
      });
      expect(response.status).toBe(204);
    }

    expect(world.notebooks.statsFor(bob.id, { notebookId: bobNotebook.id })).toMatchObject([
      { day: "2026-10-14", conflicts: 2, errors: 4, pushes: 6, pulls: 8, deletes: 10 },
    ]);
    expect(world.notebooks.statsFor(bob.id, { notebookId: aliceNotebook.id })).toEqual([]);
    expect(world.notebooks.statsFor(bob.id, { notebookId: missingNotebookId })).toEqual([]);
    expect(world.notebooks.statsFor(alice.id)).toEqual([]);
  });
});

describe("§4.7 · `/v1/events`（SSE 中继）", () => {
  /** 读出流的第一块（够了 —— 首帧就是 `ready`）。 */
  async function firstChunk(response: Response): Promise<string> {
    const reader = response.body!.getReader();
    const { value } = await reader.read();
    await reader.cancel();
    return new TextDecoder().decode(value);
  }

  it("★ 令牌可以走**查询串**（`EventSource` 不能设置请求头 —— 这是浏览器限制，不是我们的选择）", async () => {
    /*
     * §4.7 第 529 行明确写了「`authToken`（**query 参数**或 cookie）」。
     * 别的接口一律要求 `Authorization` 头；只有 SSE 这一条给查询串的路。
     */
    const world = makeWorld();
    const account = world.account();
    const notebook = world.notebook(account.id);

    const response = await world.app.request(`/v1/events?nb=${notebook.id}&authToken=${account.token}`);
    expect(response.status).toBe(200);
    expect(await firstChunk(response)).toContain("event: ready");
  });

  it("`Authorization` 头也照常能用（非浏览器客户端会带）", async () => {
    const world = makeWorld();
    const account = world.account();
    const notebook = world.notebook(account.id);
    const response = await world.app.request(`/v1/events?nb=${notebook.id}`, { headers: { authorization: `Bearer ${account.token}` } });
    expect(response.status).toBe(200);
    await firstChunk(response);
  });

  it("没有令牌 ⇒ 401", async () => {
    const world = makeWorld();
    const account = world.account();
    const notebook = world.notebook(account.id);
    const response = await world.app.request(`/v1/events?nb=${notebook.id}`);
    expect(response.status).toBe(401);
  });

  it("★ 非成员 ⇒ 404，且与「笔记本不存在」**不可区分**（§4.4 纪律 2）", async () => {
    const world = makeWorld();
    const owner = world.account();
    const stranger = world.account();
    const notebook = world.notebook(owner.id);

    const nonMember = await world.app.request(`/v1/events?nb=${notebook.id}&authToken=${stranger.token}`);
    const nonexistent = await world.app.request(`/v1/events?nb=00000000-0000-4000-8000-000000000000&authToken=${stranger.token}`);
    expect(nonMember.status).toBe(404);
    expect(nonexistent.status).toBe(404);
    // 文案也必须一样（否则等于告诉攻击者「这个笔记本存在」）。
    expect(await nonMember.text()).toBe(await nonexistent.text());
  });

  it("★ 响应头禁止中间层缓存/缓冲（否则事件会攒到连接关闭才发 —— §4.8 的 Quick Tunnel 教训）", async () => {
    const world = makeWorld();
    const account = world.account();
    const notebook = world.notebook(account.id);
    const response = await world.app.request(`/v1/events?nb=${notebook.id}&authToken=${account.token}`);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("cache-control")).toContain("no-transform");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    await firstChunk(response);
  });

  it("★ 首帧带**服务端当前**游标（不是回显客户端传的 since）—— 客户端靠它判断落后没落后（M3）", async () => {
    /*
     * 以前 `ready` 回显的是客户端传来的 `since`，而客户端**从不传** ⇒ 恒为 null ⇒
     * 客户端既不会「核对为最新」也没有任何信号补一轮（启动同步被整段跳过）。
     */
    const world = makeWorld();
    const account = world.account();
    const notebook = world.notebook(account.id);

    const response = await world.app.request(`/v1/events?nb=${notebook.id}&authToken=${account.token}&since=5`);
    const chunk = await firstChunk(response);

    expect(chunk).toContain('"cursor":"');
    // 越是「回显」就越会等于 5；这里是服务端自己的 update_seq（假库的形状是 `N-fake`）。
    expect(chunk).not.toContain('"cursor":"5"');
    expect(chunk).toMatch(/"cursor":"[^"]*-fake"/);
    expect(chunk).toContain("heartbeatMs");
  });

  it("★ 首帧游标查询挂起时断开 ⇒ 计数立即释放，连续 4 次后第 5 条仍可建立", async () => {
    /*
     * 旧实现把 `abort` 监听放在 `await currentCursor(...)` 之后。客户端在游标查询
     * 期间断开时，abort 事件已经发完，再监听也不会补发 —— 计数会永久泄漏。
     */
    const world = makeWorld();
    const account = world.account();
    const notebook = world.notebook(account.id);
    const hangingInfo = vi.spyOn(world.couch, "databaseInfo").mockImplementation(() => new Promise(() => {}));

    try {
      for (let index = 0; index < 4; index += 1) {
        const controller = new AbortController();
        const response = await world.app.request(`/v1/events?nb=${notebook.id}&authToken=${account.token}`, { signal: controller.signal });
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        const closed = reader.read();
        controller.abort();
        await expect(closed).resolves.toMatchObject({ done: true });
      }
    } finally {
      hangingInfo.mockRestore();
    }

    const accepted = await world.app.request(`/v1/events?nb=${notebook.id}&authToken=${account.token}`);
    expect(accepted.status).toBe(200);
    expect(await firstChunk(accepted)).toContain("event: ready");
  });

  it("★ 监听注册前 signal 就已 aborted ⇒ 不查询游标、不占名额", async () => {
    const world = makeWorld();
    const account = world.account();
    const notebook = world.notebook(account.id);
    const databaseInfo = vi.spyOn(world.couch, "databaseInfo");

    for (let index = 0; index < 4; index += 1) {
      const controller = new AbortController();
      controller.abort();
      const response = await world.app.request(`/v1/events?nb=${notebook.id}&authToken=${account.token}`, { signal: controller.signal });
      expect(response.status).toBe(200);
      await expect(response.body!.getReader().read()).resolves.toMatchObject({ done: true });
    }

    expect(databaseInfo).not.toHaveBeenCalled();
    const accepted = await world.app.request(`/v1/events?nb=${notebook.id}&authToken=${account.token}`);
    expect(accepted.status).toBe(200);
    expect(await firstChunk(accepted)).toContain("event: ready");
  });

  it("★ 连接被中途掐断（enqueue 抛错、没有 abort）⇒ 计数必须释放（M4）", async () => {
    /*
     * 旧实现里 `send` 失败只置 `closed = true`，而 `cleanup` 第一行是 `if (closed) return` ——
     * 于是 abort 到达时直接返回、计数永不递减。泄漏 4 次之后，这个账号的实时连接
     * 全被 429 拒绝，直到进程重启。
     */
    vi.useFakeTimers();
    try {
      const world = makeWorld();
      const account = world.account();
      const notebook = world.notebook(account.id);

      for (let index = 0; index < 4; index += 1) {
        const response = await world.app.request(`/v1/events?nb=${notebook.id}&authToken=${account.token}`);
        const reader = response.body!.getReader();
        const first = await reader.read();
        expect(new TextDecoder().decode(first.value)).toContain("event: ready");
        // 客户端「悄悄走了」：取消 body，但**不**触发请求的 abort。
        await reader.cancel();
      }

      // 4 条都还挂在计数上 ⇒ 第 5 条被拒。
      const rejected = await world.app.request(`/v1/events?nb=${notebook.id}&authToken=${account.token}`);
      expect(rejected.status).toBe(429);

      // 推进到心跳：下一次 send 的 enqueue 会抛 ⇒ release() ⇒ 计数递减。
      await vi.advanceTimersByTimeAsync(30_000);

      const accepted = await world.app.request(`/v1/events?nb=${notebook.id}&authToken=${account.token}`);
      expect(accepted.status).toBe(200);
      await accepted.body!.cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  it("★ 连接数超上限 ⇒ 429（明确拒绝，不是静默把旧的踢掉）", async () => {
    const world = makeWorld();
    const account = world.account();
    const notebook = world.notebook(account.id);
    // 默认上限 4：开满之后第 5 条要被拒。
    const opened: Response[] = [];
    for (let index = 0; index < 4; index += 1) {
      const response = await world.app.request(`/v1/events?nb=${notebook.id}&authToken=${account.token}`);
      opened.push(response);
      await firstChunk(response);
    }
    const extra = await world.app.request(`/v1/events?nb=${notebook.id}&authToken=${account.token}`);
    expect(extra.status).toBe(429);
    expect(await extra.text()).toContain("实时连接太多");
  });
});

describe("批量取 · `POST /v1/files`（把请求数从「= 文件数」压到「文件数 / 批量」）", () => {
  /** 造一个带附件的假库（`attachments` 的键是 `db/id/blob`）。 */
  function seedDocs(world: World, dbName: string, entries: { did: string; path: string; text: string; hash: string }[]): void {
    const docs = world.fake.databases.get(dbName)!;
    for (const entry of entries) {
      docs.set(entry.did, { _id: entry.did, _rev: "1-a", path: entry.path, hash: entry.hash });
      world.fake.attachments.set(`${dbName}/${entry.did}/blob`, new TextEncoder().encode(entry.text));
    }
  }

  it("一次拿回多条：正文与内容标识都对", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    seedDocs(world, notebook.dbName, [
      { did: "f:a", path: "a.md", text: "# a", hash: "a".repeat(64) },
      { did: "f:b", path: "b.md", text: "# b", hash: "b".repeat(64) },
    ]);

    const response = await call(world, `/v1/files?nb=${notebook.id}`, {
      method: "POST",
      headers: { ...auth(alice.token), "content-type": "application/json" },
      body: JSON.stringify({ dids: ["f:a", "f:b"] }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { files: { did: string; hash: string; rev: string; data: string }[] };
    expect(body.files.map((file) => file.did).sort()).toEqual(["f:a", "f:b"]);
    const a = body.files.find((file) => file.did === "f:a")!;
    expect(a.hash).toBe("a".repeat(64));
    expect(Buffer.from(a.data, "base64").toString("utf8")).toBe("# a");
  });

  it("不存在的 did **直接跳过**，不编造（客户端按「没有这一条」处理）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    seedDocs(world, notebook.dbName, [{ did: "f:a", path: "a.md", text: "# a", hash: "a".repeat(64) }]);

    const response = await call(world, `/v1/files?nb=${notebook.id}`, {
      method: "POST",
      headers: { ...auth(alice.token), "content-type": "application/json" },
      body: JSON.stringify({ dids: ["f:a", "f:missing"] }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { files: { did: string }[] };
    expect(body.files.map((file) => file.did)).toEqual(["f:a"]);
  });

  it("请求体不合法 ⇒ 400（不猜）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const response = await call(world, `/v1/files?nb=${notebook.id}`, {
      method: "POST",
      headers: { ...auth(alice.token), "content-type": "application/json" },
      body: JSON.stringify({ dids: [] }),
    });
    expect(response.status).toBe(400);
  });

  it("★ 单条都合规、整批超限 ⇒ 413，且响应体很小（没有把整批编码进内存）", async () => {
    // 上限调到 1 KiB，避免用例真的分配 8 MiB；语义与默认值完全一样。
    const world = makeWorld({ env: { FILES_BATCH_MAX_BYTES: "1024" } });
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const text = "x".repeat(800); // 单条 800 B < maxFileBytes，也 < 整批上限
    seedDocs(world, notebook.dbName, [
      { did: "f:a", path: "a.md", text, hash: "a".repeat(64) },
      { did: "f:b", path: "b.md", text, hash: "b".repeat(64) },
    ]);

    const response = await call(world, `/v1/files?nb=${notebook.id}`, {
      method: "POST",
      headers: { ...auth(alice.token), "content-type": "application/json" },
      body: JSON.stringify({ dids: ["f:a", "f:b"] }),
    });
    expect(response.status).toBe(413);
    const body = (await response.json()) as { error: string; code: string };
    expect(body.code).toBe("too-large");
    expect(body.error).toContain("超过上限");
    expect(body.error).toContain("分批");
    // 错误响应只该是那一小段文案：如果先编码再判定，这里会带上 >1 KiB 的 base64。
    expect(JSON.stringify(body).length).toBeLessThan(512);
  });

  it("整批上限按**累计原始字节**算：刚好在上限内 200，多一条就 413", async () => {
    const world = makeWorld({ env: { FILES_BATCH_MAX_BYTES: "1000" } });
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    seedDocs(world, notebook.dbName, [
      { did: "f:a", path: "a.md", text: "a".repeat(600), hash: "a".repeat(64) },
      { did: "f:b", path: "b.md", text: "b".repeat(400), hash: "b".repeat(64) },
      { did: "f:c", path: "c.md", text: "c".repeat(1), hash: "c".repeat(64) },
    ]);

    const within = await call(world, `/v1/files?nb=${notebook.id}`, {
      method: "POST",
      headers: { ...auth(alice.token), "content-type": "application/json" },
      body: JSON.stringify({ dids: ["f:a", "f:b"] }),
    });
    expect(within.status).toBe(200);

    const over = await call(world, `/v1/files?nb=${notebook.id}`, {
      method: "POST",
      headers: { ...auth(alice.token), "content-type": "application/json" },
      body: JSON.stringify({ dids: ["f:a", "f:b", "f:c"] }),
    });
    expect(over.status).toBe(413);
  });

  it("★ 200 个 did 有界并发，结果顺序与输入一致", async () => {
    const world = makeWorld({ env: { FILES_BATCH_CONCURRENCY: "4" } });
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const entries = Array.from({ length: 200 }, (_, index) => ({
      did: `f:${index.toString(16).padStart(4, "0")}`,
      path: `bulk/${index}.md`,
      text: `#${index}`,
      hash: index.toString(16).padStart(64, "0"),
    }));
    seedDocs(world, notebook.dbName, entries);

    let active = 0;
    let peak = 0;
    world.fake.beforeAttachmentGet = async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
    };

    const response = await call(world, `/v1/files?nb=${notebook.id}`, {
      method: "POST",
      headers: { ...auth(alice.token), "content-type": "application/json" },
      body: JSON.stringify({ dids: entries.map((entry) => entry.did) }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { files: { did: string; data: string }[] };
    // 输入顺序 = 输出顺序；并发只影响完成顺序，不影响组装顺序。
    expect(body.files.map((file) => file.did)).toEqual(entries.map((entry) => entry.did));
    expect(Buffer.from(body.files[137]!.data, "base64").toString("utf8")).toBe("#137");
    expect(peak).toBeGreaterThanOrEqual(2);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it("整批超限后不再领新条目（并发不会把剩余 200 个都拉下来）", async () => {
    const world = makeWorld({ env: { FILES_BATCH_MAX_BYTES: "100", FILES_BATCH_CONCURRENCY: "4" } });
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const entries = Array.from({ length: 200 }, (_, index) => ({
      did: `f:${index.toString(16).padStart(4, "0")}`,
      path: `bulk/${index}.md`,
      text: "x".repeat(10),
      hash: index.toString(16).padStart(64, "0"),
    }));
    seedDocs(world, notebook.dbName, entries);

    let requested = 0;
    world.fake.beforeAttachmentGet = async () => {
      requested += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
    };

    const response = await call(world, `/v1/files?nb=${notebook.id}`, {
      method: "POST",
      headers: { ...auth(alice.token), "content-type": "application/json" },
      body: JSON.stringify({ dids: entries.map((entry) => entry.did) }),
    });
    expect(response.status).toBe(413);
    // 100 B 上限 / 10 B 一条 = 10 条，再加最多次并发数的在途请求。
    expect(requested).toBeLessThanOrEqual(20);
    expect(requested).toBeLessThan(entries.length);
  });

  it("单条超限也停止继续下载剩余条目", async () => {
    const world = makeWorld({ env: { MAX_FILE_BYTES: "5", FILES_BATCH_CONCURRENCY: "4" } });
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const entries = Array.from({ length: 40 }, (_, index) => ({
      did: `f:${index.toString(16).padStart(4, "0")}`,
      path: `bulk/${index}.md`,
      text: "x".repeat(10),
      hash: index.toString(16).padStart(64, "0"),
    }));
    seedDocs(world, notebook.dbName, entries);

    let requested = 0;
    world.fake.beforeAttachmentGet = async () => {
      requested += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
    };

    const response = await call(world, `/v1/files?nb=${notebook.id}`, {
      method: "POST",
      headers: { ...auth(alice.token), "content-type": "application/json" },
      body: JSON.stringify({ dids: entries.map((entry) => entry.did) }),
    });
    expect(response.status).toBe(413);
    expect(requested).toBeLessThanOrEqual(8);
  });
});

describe("列树的游标 · 增量同步的起点", () => {
  it("`/v1/tree` 返回**非空 cursor**（以前恒为 null ⇒ 检查点永远写不进去）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const did = idForPath("a.md");
    world.fake.databases.get(notebook.dbName)!.set(did, { _id: did, _rev: "1-a", path: "a.md", hash: "a".repeat(64) });

    const body = (await (await call(world, `/v1/tree?nb=${notebook.id}`, { headers: auth(alice.token) })).json()) as {
      cursor: string | null;
    };
    expect(typeof body.cursor).toBe("string");
    expect(body.cursor).not.toBe("");
  });
});

describe("★ M1 · 一次写入：hash 与正文永远同属一个 revision", () => {
  it("写入后：声明的 hash 与读回的字节一致（没有再拆成两步）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const bytes = new TextEncoder().encode("# 你好");
    const path = "a.md";
    const did = idForPath(path);
    const HASH = hashOf(bytes);

    const put = await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(did)}&path=${encodeURIComponent(path)}`, {
      method: "PUT",
      headers: { ...auth(alice.token), "x-opennote-hash": HASH },
      body: bytes,
    });
    expect(put.status).toBe(201);
    const putBody = (await put.json()) as { rev: string; hash: string };
    expect(putBody.hash).toBe(HASH);

    const get = await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(did)}`, { headers: auth(alice.token) });
    expect(get.status).toBe(200);
    // 三个东西必须来自**同一个** revision：hash 头、rev 头、正文。
    expect(get.headers.get("x-opennote-hash")).toBe(HASH);
    expect(get.headers.get("x-opennote-rev")).toBe(putBody.rev);
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(bytes);
  });

  it("CAS 冲突 ⇒ 文档与正文**都不变**（绝不留「新 hash + 旧正文」）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const original = new TextEncoder().encode("原始正文");
    const path = "a.md";
    const did = idForPath(path);
    const HASH = hashOf(original);

    const put = await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(did)}&path=${encodeURIComponent(path)}`, {
      method: "PUT",
      headers: { ...auth(alice.token), "x-opennote-hash": HASH },
      body: original,
    });
    const putBody = (await put.json()) as { rev: string };

    const conflict = await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(did)}&path=${encodeURIComponent(path)}`, {
      method: "PUT",
      headers: { ...auth(alice.token), "if-match": "S".repeat(64), "x-opennote-hash": hashOf("对方不该被写进来") },
      body: new TextEncoder().encode("对方不该被写进来"),
    });
    expect(conflict.status).toBe(409);
    const body = (await conflict.json()) as { current: { hash: string; rev: string } };
    expect(body.current.hash).toBe(HASH);
    expect(body.current.rev).toBe(putBody.rev);

    // 冲突之后读回来的仍然是原来那一版（正文与标识都自洽）。
    const get = await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(did)}`, { headers: auth(alice.token) });
    expect(get.headers.get("x-opennote-hash")).toBe(HASH);
    expect(get.headers.get("x-opennote-rev")).toBe(putBody.rev);
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(original);
  });
});

describe("★ M2 · /v1/tree 的翻页锚点是**原始行**的最后一条", () => {
  it("整页被过滤掉一部分时，nextStartKey 仍然指向原始页的边界（不是可见条目的边界）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const docs = world.fake.databases.get(notebook.dbName)!;
    // 两条原始行：一条正常；另一条是墓碑（会被过滤掉）。
    const aDid = idForPath("a.md");
    docs.set(aDid, { _id: aDid, _rev: "1-a", path: "a.md", hash: "a".repeat(64) });
    docs.set("f:b", { _id: "f:b", _rev: "1-b", _deleted: true });

    const response = await call(world, `/v1/tree?nb=${notebook.id}&limit=2`, { headers: auth(alice.token) });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { truncated: boolean; nextStartKey?: string; files: { did: string }[] };

    expect(body.truncated).toBe(true);
    expect(body.files.map((file) => file.did)).toEqual([aDid]);
    // ★ 锚点是 f:b（原始行最后一条）。取「可见条目的最后一条」会得到上一条 —— 下一页就重叠了。
    expect(body.nextStartKey).toBe("f:b");
  });

  it("不 truncated 时**不带** nextStartKey（没有下一页）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const did = idForPath("a.md");
    world.fake.databases.get(notebook.dbName)!.set(did, { _id: did, _rev: "1-a", path: "a.md", hash: "a".repeat(64) });

    const response = await call(world, `/v1/tree?nb=${notebook.id}&limit=5`, { headers: auth(alice.token) });
    const body = (await response.json()) as { truncated: boolean; nextStartKey?: string };
    expect(body.truncated).toBe(false);
    expect(body.nextStartKey).toBeUndefined();
  });
});

describe("★ N4 · CouchDB 的墓碑标记是 `_deleted`", () => {
  it("带 `_deleted: true` 的文档不进树（即使它居然还带着 hash）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const docs = world.fake.databases.get(notebook.dbName)!;
    const aDid = idForPath("a.md");
    const bDid = idForPath("b.md");
    docs.set(aDid, { _id: aDid, _rev: "1-a", path: "a.md", hash: "a".repeat(64) });
    // 一条「带 hash 的墓碑」——真实 CouchDB 不会这样，但判据不该依赖这种巧合。
    docs.set(bDid, { _id: bDid, _rev: "1-b", path: "b.md", hash: "b".repeat(64), _deleted: true });

    const response = await call(world, `/v1/tree?nb=${notebook.id}&limit=10`, { headers: auth(alice.token) });
    const body = (await response.json()) as { files: { did: string }[] };
    expect(body.files.map((file) => file.did)).toEqual([aDid]);
  });
});

/* ========================================================================== */

describe("控制台取数 · 服务端在数据面上**自己数**（不依赖客户端上报）", () => {
  /*
   * 背景：控制台的流量图、冲突页、用量条原先都依赖 `client_stats`（客户端 `POST /v1/stats`）
   * 与 `quota_usage.bytes_used`。而**当前客户端从不调用 `/v1/stats`**，后者也从来没被更新过 ——
   * 于是那三个数字在生产上恒为 0，且没有任何报错。
   *
   * 这一组钉住新的记账点：每一次真实的拉/推/删/冲突都留一行，占用量跟着正文字节数走。
   */

  it("读一次树 = 一次 pull；写一次文件 = 一次 push", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);

    await call(world, `/v1/tree?nb=${notebook.id}`, { headers: auth(alice.token) });
    await call(world, `/v1/file?nb=${notebook.id}&did=f:a`, { method: "PUT", headers: auth(alice.token), body: "hello" });

    const rows = world.notebooks.activityForAccount(alice.id, { notebookId: notebook.id });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ pulls: 1, pushes: 1, conflicts: 0, errors: 0 });
  });

  it("★ `If-Match` 对不上产生的 409 记成一次 conflict（这是「冲突」唯一的真实来源）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    await call(world, `/v1/file?nb=${notebook.id}&did=f:a`, { method: "PUT", headers: auth(alice.token), body: "v1" });

    const conflict = await call(world, `/v1/file?nb=${notebook.id}&did=f:a`, {
      method: "PUT",
      // 一个不存在的 base rev：服务端必须回 409 + 当前值。
      headers: { ...auth(alice.token), "if-match": "b".repeat(64), "x-opennote-hash": hashOf("v2") },
      body: "v2",
    });
    expect(conflict.status).toBe(409);

    const rows = world.notebooks.activityForAccount(alice.id, { notebookId: notebook.id });
    expect(rows[0]!.conflicts).toBe(1);
    /*
     * 两次 PUT ⇒ **两次 push**（冲突那一次客户端也确实推了，它只是没写进去）。
     * 所以 `conflicts` 与 `pushes` 不是互斥的两桶：读的时候要按「冲突 / 推送」的比例看，
     * 而不是指望推送数里已经扣掉了冲突。断在这里是为了钉住这个语义。
     */
    expect(rows[0]!.pushes).toBe(2);
  });

  it("占用跟着正文字节走：写大 → 覆盖成小 → 删除归零", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id, "明文", "none");
    const firstHash = hashOf("0123456789");
    const headers = { ...auth(alice.token), "x-opennote-hash": firstHash };

    await call(world, `/v1/file?nb=${notebook.id}&did=f:a`, { method: "PUT", headers, body: "0123456789" });
    expect(world.notebooks.notebookBytesOf(notebook.id)).toBe(10);

    /*
     * 覆盖写变小：占用要**变小**（这正是 `MAX(0, old + delta)` 那个 SQL 的考点）。
     *
     * ⚠️ 覆盖必须带 `If-Match` —— 缺省 If-Match 的语义是「只允许新建」，服务端会回 409。
     * 这正是客户端 CAS 的形状：基线里的 hash 就是 If-Match。
     */
    const overwrite = await call(world, `/v1/file?nb=${notebook.id}&did=f:a`, {
      method: "PUT",
      headers: { ...auth(alice.token), "if-match": firstHash, "x-opennote-hash": hashOf("012") },
      body: "012",
    });
    expect(overwrite.status).toBe(200);
    expect(world.notebooks.notebookBytesOf(notebook.id)).toBe(3);

    await call(world, `/v1/file?nb=${notebook.id}&did=f:a`, { method: "DELETE", headers: auth(alice.token) });
    expect(world.notebooks.notebookBytesOf(notebook.id)).toBe(0);
  });

  it("账号用量 = 名下所有库之和（`/v1/account` 的配额读的就是它）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const a = world.notebook(alice.id, "a", "none");
    const b = world.notebook(alice.id, "b", "none");
    await call(world, `/v1/file?nb=${a.id}&did=f:a`, { method: "PUT", headers: auth(alice.token), body: "12345" });
    await call(world, `/v1/file?nb=${b.id}&did=f:b`, { method: "PUT", headers: auth(alice.token), body: "123" });
    expect(world.notebooks.quotaOf(alice.id).bytesUsed).toBe(8);
  });

  it("★ `PUT /v1/checkpoint` 会**登记设备**（客户端从不调 `/v1/devices`，这是唯一的来源）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const deviceId = alice.deviceId;

    // 先确认之前是空的（否则下面那条可能只是碰巧）。
    expect(world.notebooks.listDevices(alice.id)).toEqual([]);

    const response = await call(world, `/v1/checkpoint?nb=${notebook.id}`, {
      method: "PUT",
      headers: { ...auth(alice.token), "content-type": "application/json" },
      body: JSON.stringify({ deviceId, cursor: "5-abc" }),
    });
    // 检查点不回正文（`204 No Content`），与 §4.7 一致。
    expect(response.status).toBe(204);

    const devices = world.notebooks.listDevices(alice.id);
    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({ deviceId, name: null, platform: null });
    // `lastSeenAt` 要有值：控制台靠它算「30 天未同步」。
    expect(devices[0]!.lastSeenAt).toBeGreaterThan(0);
  });

  it("同一台设备重复打检查点 **不会**变成两台（deviceId 是主键）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    const deviceId = alice.deviceId;
    for (const cursor of ["1-a", "2-b"]) {
      await call(world, `/v1/checkpoint?nb=${notebook.id}`, {
        method: "PUT",
        headers: { ...auth(alice.token), "content-type": "application/json" },
        body: JSON.stringify({ deviceId, cursor }),
      });
    }
    expect(world.notebooks.listDevices(alice.id)).toHaveLength(1);
  });

  it("CouchDB 出错时记一次 error（否则「今天一片安静」与「全炸了」长得一样）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    // 把库从假 CouchDB 里删掉 ⇒ 下一次读写会失败。
    world.fake.databases.delete(notebook.dbName);

    const response = await call(world, `/v1/tree?nb=${notebook.id}`, { headers: auth(alice.token) });
    // 库没了 ⇒ CouchDB 回 404 ⇒ 照实转成 404（那不是服务端 bug，不该报 500）。
    expect(response.status).toBe(404);

    const rows = world.notebooks.activityForAccount(alice.id, { notebookId: notebook.id });
    /*
     * 两个计数都要在：`pulls` 记「客户端确实试了一次拉取」（记账发生在真正读之前），
     * `errors` 记「这一次失败了」。只记 pulls 会把「全炸了」画成一条正常流量曲线。
     */
    expect(rows[0]).toMatchObject({ errors: 1, pulls: 1 });
  });

  it("别人的流量不会算到我头上（记账按**发起请求的账号**）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const bob = world.account();
    const notebook = world.notebook(alice.id);
    world.notebooks.createInvite({ codeHash: "h1", notebookId: notebook.id, role: "editor", createdBy: alice.id });
    world.notebooks.joinByInvite("h1", bob.id);

    await call(world, `/v1/tree?nb=${notebook.id}`, { headers: auth(bob.token) });
    expect(world.notebooks.activityForAccount(alice.id)).toEqual([]);
    expect(world.notebooks.activityForAccount(bob.id)[0]).toMatchObject({ pulls: 1 });
  });
});


describe("空间配额：超出就拒收让用量变多的写", () => {
  it("超配额 → 413 + code quota；改小、删除照常放行；读不受影响", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    world.accounts.setQuota(alice.id, 10);
    const put = (path: string, body: string, ifMatch?: string) =>
      call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(idForPath(path))}&path=${encodeURIComponent(path)}`, {
        method: "PUT",
        headers: { ...auth(alice.token), ...(ifMatch === undefined ? {} : { "if-match": ifMatch }) },
        body,
      });

    const first = await put("a.md", "12345678");
    expect(first.status).toBe(201);
    const firstHash = ((await first.json()) as { hash: string }).hash;

    const over = await put("b.md", "12345678");
    expect(over.status).toBe(413);
    const body = (await over.json()) as { code: string; error: string; bytesUsed: number; bytesLimit: number };
    expect(body.code).toBe("quota");
    expect(body.error).toContain("空间已满");
    expect(body).toMatchObject({ bytesUsed: 8, bytesLimit: 10 });

    // 改小：用量变少，放行。
    const smaller = await put("a.md", "1234", firstHash);
    expect(smaller.status).toBe(200);
    expect(world.notebooks.bytesOwnedBy(alice.id)).toBe(4);

    // 腾出空间之后，原来被拒的那条能写进去了。
    expect((await put("b.md", "123456")).status).toBe(201);

    // 读不受配额影响。
    const read = await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(idForPath("a.md"))}`, { headers: auth(alice.token) });
    expect(read.status).toBe(200);
  });

  it("配额 ≤ 0 视为不限", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    world.accounts.setQuota(alice.id, 0);
    const response = await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(idForPath("a.md"))}&path=a.md`, {
      method: "PUT",
      headers: auth(alice.token),
      body: "x".repeat(100),
    });
    expect(response.status).toBe(201);
  });

  it("公开分享占用同一账号配额：分享 8B 后笔记本写 3B 被拒，撤销后放行", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    world.accounts.setQuota(alice.id, 10);
    world.accounts.db
      .prepare("INSERT INTO shares (id, account_id, name, content_type, size, sha256, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)")
      .run("share-occupies-quota", alice.id, "a.txt", "text/plain", 8, "hash", Date.now());

    const put = () =>
      call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(idForPath("a.md"))}&path=a.md`, {
        method: "PUT",
        headers: auth(alice.token),
        body: "abc",
      });

    const denied = await put();
    expect(denied.status).toBe(413);
    expect(await denied.json()).toMatchObject({ code: "quota", bytesUsed: 8, bytesLimit: 10 });
    expect(world.notebooks.bytesOwnedBy(alice.id)).toBe(0);

    world.accounts.db.prepare("UPDATE shares SET revoked_at = ? WHERE id = ?").run(Date.now(), "share-occupies-quota");
    expect((await put()).status).toBe(201);
    expect(world.notebooks.bytesOwnedBy(alice.id)).toBe(3);
  });

  it("★ 并发写同一账号、总增长超过配额 ⇒ 只有一个成功（预占要原子）", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    world.accounts.setQuota(alice.id, 10);
    // 把写入卡在「已经通过配额检查、还没落到 CouchDB」的窗口里。
    world.fake.beforePutDoc = async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    };
    const put = (path: string) =>
      call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(idForPath(path))}&path=${encodeURIComponent(path)}`, {
        method: "PUT",
        headers: auth(alice.token),
        body: "12345678",
      });

    const [first, second] = await Promise.all([put("a.md"), put("b.md")]);
    expect([first.status, second.status].sort()).toEqual([201, 413]);
    expect(world.notebooks.bytesOwnedBy(alice.id)).toBe(8);
    expect(world.notebooks.reservedBytesOf(alice.id)).toBe(0);
  });

  it("CouchDB 写入失败后预占被释放，重试不会被自己的预占挡住", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    world.accounts.setQuota(alice.id, 10);
    const put = () =>
      call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(idForPath("a.md"))}&path=a.md`, {
        method: "PUT",
        headers: auth(alice.token),
        body: "12345678",
      });

    // 只让真正的 PUT 失败：先读文档的 GET 必须正常返回，预占才会发生。
    world.fake.failNext = `PUT /${notebook.dbName}`;
    const failed = await put();
    expect(failed.status).toBe(502);
    expect(world.notebooks.reservedBytesOf(alice.id)).toBe(0);

    expect((await put()).status).toBe(201);
    expect(world.notebooks.bytesOwnedBy(alice.id)).toBe(8);
    expect(world.notebooks.reservedBytesOf(alice.id)).toBe(0);
  });

  it("CouchDB 延迟造成覆盖冲突时，409 的预占也会释放", async () => {
    const world = makeWorld();
    const alice = world.account();
    const notebook = world.notebook(alice.id);
    world.accounts.setQuota(alice.id, 100);
    const initial = await call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(idForPath("a.md"))}&path=a.md`, {
      method: "PUT",
      headers: auth(alice.token),
      body: "12345678",
    });
    expect(initial.status).toBe(201);
    const initialHash = ((await initial.json()) as { hash: string }).hash;

    world.fake.beforePutDoc = async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    };
    const overwrite = () =>
      call(world, `/v1/file?nb=${notebook.id}&did=${encodeURIComponent(idForPath("a.md"))}&path=a.md`, {
        method: "PUT",
        headers: { ...auth(alice.token), "if-match": initialHash },
        body: "1234567890123456",
      });

    const [first, second] = await Promise.all([overwrite(), overwrite()]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    expect(world.notebooks.bytesOwnedBy(alice.id)).toBe(16);
    expect(world.notebooks.reservedBytesOf(alice.id)).toBe(0);
  });
});
