/**
 * 加密笔记本：正文先到、文件名对照表（`m:pathmap`）后到，另一台设备最后都要收全。
 *
 * 甲推完文件才写对照表，乙可能恰好在这中间同步、重开，或者那个文件又没了。
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { makeSyncWorld, type SyncWorld, type TestDevice } from "./twoDevices.test-helper";

let world: SyncWorld;
beforeAll(async () => {
  world = await makeSyncWorld();
});
afterAll(() => world.close());

const MAP_REQUEST = "GET /v1/file";

/** 甲、乙都有 `a.md`，对照表也都读过了。 */
async function encryptedPair() {
  const encRoot = new Uint8Array(randomBytes(32));
  const pair = await world.pair({ encRoot });
  await pair.a.write("a.md", "a");
  await pair.a.sync();
  await pair.b.sync();
  await pair.b.sync();
  /** 乙重开应用：同一个目录、同一份游标。 */
  const reopen = async (device: TestDevice): Promise<TestDevice> => {
    await device.persist();
    return world.openDevice(pair.accountId, pair.notebookId, { encRoot, root: device.root, cursorStore: device.cursorStore });
  };
  return { ...pair, reopen };
}

const isMap = (request: { url: string }): boolean => decodeURIComponent(request.url).includes("m:pathmap");

/** 甲同步一轮；正文都推完、对照表还没写出去的那一刻做 `action`。 */
async function syncWithLateMap(a: TestDevice, action: () => Promise<void>): Promise<void> {
  let done = false;
  a.hooks.send = async (request, next) => {
    if (!done && request.method === "PUT" && isMap(request)) {
      done = true;
      await action();
    }
    return next();
  };
  await a.sync();
  delete a.hooks.send;
  expect(done).toBe(true);
}

/** 甲的对照表一直写不出去（旧版客户端就是这样）。 */
function neverPublish(a: TestDevice): void {
  a.hooks.send = (request, next) => {
    if (request.method === "PUT" && isMap(request)) throw new Error("对照表写不出去");
    return next();
  };
}

/** 空闲一轮发了哪些请求。 */
async function requestsOf(device: TestDevice): Promise<string[]> {
  device.requests.length = 0;
  const { result, status } = await device.sync();
  expect(result, JSON.stringify(status)).not.toBeNull();
  return [...device.requests];
}

const trees = (requests: string[]): number => requests.filter((request) => request.includes("/tree")).length;
const ledgerText = (device: TestDevice): Promise<string> => fs.readFile(join(device.root, ".opennote/sync.json"), "utf8");

describe("对照表发布前，另一台已经同步过", () => {
  it.each([1, 2, 3])("★ 同步了 %i 轮 ⇒ 表到了之后照样拿到新文件", async (rounds) => {
    const { a, b } = await encryptedPair();
    await a.write("new.md", "新");
    await syncWithLateMap(a, async () => {
      for (let i = 0; i < rounds; i += 1) expect((await b.sync()).result?.unknownDids).toHaveLength(1);
      expect(await b.files()).toEqual(["a.md"]);
    });
    expect((await b.sync()).result?.unknownDids).toEqual([]);
    expect(await b.files()).toEqual(["a.md", "new.md"]);
    expect(await b.read("new.md")).toBe("新");
  });

  it.each([1, 2])("★ 同步了 %i 轮、又重开了应用 ⇒ 照样拿到", async (rounds) => {
    const { a, b, reopen } = await encryptedPair();
    await a.write("new.md", "新");
    let again = b;
    await syncWithLateMap(a, async () => {
      for (let i = 0; i < rounds; i += 1) await b.sync();
      again = await reopen(b);
    });
    await again.sync();
    expect(again).not.toBe(b);
    expect(await again.files()).toEqual(["a.md", "new.md"]);
  });

  it("★ 给文件夹改名 ⇒ 一批新路径都收全，旧的不留", async () => {
    const { a, b } = await encryptedPair();
    const names = Array.from({ length: 12 }, (_, index) => `${String(index).padStart(2, "0")}.md`);
    for (const name of names) await a.write(`旧/${name}`, name);
    await a.sync();
    await b.sync();
    expect(await b.files()).toHaveLength(13);
    await a.move("旧", "新");
    await syncWithLateMap(a, async () => {
      await b.sync();
      await b.sync();
    });
    await b.sync();
    expect(await b.files()).toEqual(["a.md", ...names.map((name) => `新/${name}`)]);
    for (const name of names) expect(await b.read(`新/${name}`)).toBe(name);
  });

  it("★ 读到了表，那一轮却没做完 ⇒ 下一轮接着拿", async () => {
    const { a, b } = await encryptedPair();
    await a.write("new.md", "新");
    await syncWithLateMap(a, async () => void (await b.sync()));
    b.hooks.send = (request, next) => {
      if (request.url.includes("/tree")) throw new Error("断网");
      return next();
    };
    expect((await b.sync()).result).toBeNull();
    delete b.hooks.send;
    await b.sync();
    expect(await b.files()).toEqual(["a.md", "new.md"]);
  });

  it("本机也建了同一个名字 ⇒ 当场认出来，两边内容相同就对上，不再挂着", async () => {
    const { a, b } = await encryptedPair();
    neverPublish(a);
    await a.write("new.md", "新");
    await a.sync();
    expect((await b.sync()).result?.unknownDids).toHaveLength(1);
    await b.write("new.md", "新");
    expect((await b.sync()).result).toMatchObject({ unknownDids: [], pushed: 0, conflicts: [], pushConflicts: [] });
  });
});

describe("请求数", () => {
  it("★ 表发布前文件又被删了 ⇒ 不再挂着，空闲一轮的请求数和从没见过它时一样", async () => {
    const { a, b } = await encryptedPair();
    const before = await requestsOf(b);
    neverPublish(a);
    await a.write("tmp.md", "x");
    await a.sync();
    expect((await b.sync()).result?.unknownDids).toHaveLength(1);
    await a.remove("tmp.md");
    await a.sync();
    const { result } = await b.sync();
    expect(result?.unknownDids).toEqual([]);
    expect(b.ledger.unknownDids).toEqual({});
    expect(await requestsOf(b)).toEqual(before);
  });

  it("★ 表始终没有 ⇒ 空闲一轮只多读一次对照表，从不列整树；那篇再改也不列", async () => {
    const { a, b, reopen } = await encryptedPair();
    const before = await requestsOf(b);
    neverPublish(a);
    await a.write("new.md", "1");
    await a.sync();
    await b.sync();
    for (let i = 0; i < 3; i += 1) expect((await requestsOf(b)).sort()).toEqual([...before, MAP_REQUEST].sort());

    await a.write("new.md", "2");
    await a.sync();
    const edited = await requestsOf(b);
    expect(trees(edited)).toBe(0);
    expect(edited).toHaveLength(before.length + 1);

    // 重开后的第一轮本来就要读一次表，不会再多。
    const again = await reopen(b);
    expect((await requestsOf(again)).sort()).toEqual([...before, MAP_REQUEST].sort());
  });
});

describe("账本", () => {
  it("★ 只多一串认不出的 did：没有文件名，没有密钥", async () => {
    const { a, b } = await encryptedPair();
    await b.persist();
    const plain = JSON.parse(await ledgerText(b)) as object;
    await a.write("机密/客户名单.md", "x");
    await syncWithLateMap(a, async () => {
      await b.sync();
      await b.persist();
    });
    const text = await ledgerText(b);
    const parsed = JSON.parse(text) as { unknownDids: Record<string, string> };
    expect(Object.keys(parsed).sort()).toEqual(Object.keys(plain).sort());
    expect(Object.keys(parsed.unknownDids)).toEqual([a.session.deps.didOf("机密/客户名单.md")]);
    expect(text).not.toContain("客户名单");
  });

  it("★ 已经卡住的旧账本（没有这个字段）⇒ 升级后列一次整树补上，之后恢复增量", async () => {
    const { a, b, reopen } = await encryptedPair();
    await a.write("new.md", "新");
    await syncWithLateMap(a, async () => void (await b.sync()));
    // 旧版就是这样卡住的：视图和游标都越过了它，却没有记下来。
    delete b.ledger.unknownDids;
    const again = await reopen(b);
    expect(trees(await requestsOf(again))).toBe(1);
    expect(await again.files()).toEqual(["a.md", "new.md"]);
    expect(trees(await requestsOf(again))).toBe(0);
  });

  it("明文笔记本不记这个字段", async () => {
    const { a, b } = await world.pair();
    await a.write("a.md", "a");
    await a.sync();
    await b.sync();
    await b.sync();
    expect(b.ledger).not.toHaveProperty("unknownDids");
  });
});

describe("对照表发布前看到的改名：旧名删了、新名还认不出，不算删除", () => {
  const trashed = (device: TestDevice): Promise<string[]> => fs.readdir(join(device.root, ".opennote/trash")).catch(() => []);

  it("同一轮里看到旧名没了和新名的正文 ⇒ 旧文件不进回收站", async () => {
    const { a, b } = await encryptedPair();
    await a.move("a.md", "改名.md");
    await syncWithLateMap(a, async () => {
      await b.sync();
      expect(await b.files()).toEqual([]);
    });
    await b.sync();
    expect(await b.files()).toEqual(["改名.md"]);
    expect(await trashed(b)).toEqual([]);
  });

  it("先看到新名的正文，重开之后才看到旧名没了 ⇒ 旧文件不进回收站", async () => {
    const { a, b, reopen } = await encryptedPair();
    neverPublish(a);
    await a.write("改名.md", "a");
    await a.sync();
    await b.sync();
    const again = await reopen(b);
    await a.remove("a.md");
    await a.sync();
    await again.sync();
    expect(await again.files()).toEqual([]);
    expect(await trashed(again)).toEqual([]);
    delete a.hooks.send;
    await a.sync();
    await again.sync();
    expect(await again.files()).toEqual(["改名.md"]);
  });

  it("真的删了 ⇒ 照样进回收站", async () => {
    const { a, b } = await encryptedPair();
    neverPublish(a);
    await a.write("另一篇.md", "别的内容");
    await a.remove("a.md");
    await a.sync();
    await b.sync();
    expect(await trashed(b)).toEqual(["a.md"]);
  });
});
