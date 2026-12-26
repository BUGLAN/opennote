/**
 * 每保存一次只跑一轮同步：自己推上去的东西引发的远端信号不再触发第二轮，
 * 而别的设备的改动（包括正好夹在本机这一轮中间的）照样收得到。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { EventStreamLike } from "../src/sync/stream";
import { openNodeEventStream } from "./nodeEventSource.test-helper";
import { makeSyncWorld, type SyncWorld, type TestDevice } from "./twoDevices.test-helper";

let world: SyncWorld;
beforeAll(async () => {
  world = await makeSyncWorld();
});
afterAll(async () => {
  await world.close();
});

/** 由用例决定什么时候来事件的流。 */
function manualStream() {
  const listeners = new Map<string, (event: { data?: string }) => void>();
  const stream: EventStreamLike = { close: () => undefined, addEventListener: (type, listener) => void listeners.set(type, listener) };
  return { open: () => stream, emit: (type: string, cursor: string) => listeners.get(type)?.({ data: JSON.stringify({ cursor, count: 1 }) }) };
}

/** 服务端此刻的游标（`change` / `ready` 事件里带的就是它）。 */
const remoteCursor = async (device: TestDevice): Promise<string> => {
  const response = await fetch(`${world.baseUrl}/v1/tree?nb=${device.ledger.remote.notebookId}&limit=1`, { headers: { authorization: `Bearer ${device.authToken}` } });
  return ((await response.json()) as { cursor: string }).cursor;
};

const NOTES = 30;

/** 甲有 30 篇已同步的笔记，接着一条由用例控制的流；乙是另一台设备。计数从这里开始。 */
async function openWithStream() {
  const { accountId, notebookId, b } = await world.pair();
  const stream = manualStream();
  const a = await world.openDevice(accountId, notebookId, { openEventStream: stream.open });
  for (let index = 0; index < NOTES; index += 1) await a.write(`n${index}.md`, `${index}`);
  await a.sync();
  await a.sync();
  await b.sync();
  a.controller.start();
  stream.emit("ready", await remoteCursor(a));
  // 连上后还要扫一遍本地才算核对完；不等它，它会把用例接着写的内容当成「没推的改动」再同步一轮。
  await vi.waitFor(() => expect(a.logs.at(-1)).toContain("[sync] 连上后核对：已是最新"));
  const stats: string[] = [];
  a.hooks.onStat = (path) => void stats.push(path);
  a.requests.length = 0;
  return { a, b, stream, stats };
}

const ONE_PUSH_ROUND = ["GET /v1/changes", "PUT /v1/file", "PUT /v1/checkpoint"];

describe("每保存一次只跑一轮同步", () => {
  it("自己推送引发的信号不触发第二轮：请求只有一组，每个文件的信息只读一遍", async () => {
    const { a, stream, stats } = await openWithStream();
    for (let save = 1; save <= 3; save += 1) {
      stats.length = 0;
      a.requests.length = 0;
      await a.write("n0.md", `第 ${save} 次保存`);
      await a.session.runner.request("local-write");
      stream.emit("change", await remoteCursor(a));
      await vi.waitFor(() => expect(a.logs.at(-1)).toContain("不再同步"));

      expect(a.requests).toEqual(ONE_PUSH_ROUND);
      expect(stats.filter((path) => /^n\d+\.md$/.test(path))).toHaveLength(NOTES);
    }
    a.controller.stop();
  });

  it("信号在这一轮还没跑完时就到了 ⇒ 等跑完再判，同样只有一轮", async () => {
    const { a, stream } = await openWithStream();
    a.hooks.send = async (request, next) => {
      const response = await next();
      if (request.method === "PUT" && request.url.includes("/v1/file")) stream.emit("change", await remoteCursor(a));
      return response;
    };
    await a.write("n0.md", "新内容");
    await a.session.runner.request("local-write");
    expect(a.requests).toEqual(ONE_PUSH_ROUND);
    a.controller.stop();
  });

  it("断线重连：远端只多了自己推的 ⇒ 不同步；多了别人的 ⇒ 补一轮", async () => {
    const { a, b, stream } = await openWithStream();
    await a.write("n0.md", "新内容");
    await a.session.runner.request("local-write");
    a.requests.length = 0;
    stream.emit("ready", await remoteCursor(a));
    await vi.waitFor(() => expect(a.logs.at(-1)).toContain("[sync] 连上后核对：已是最新"));
    expect(a.requests).toEqual([]);

    await b.write("fromB.md", "B 的");
    await b.sync();
    stream.emit("ready", await remoteCursor(a));
    await vi.waitFor(async () => expect(await a.read("fromB.md")).toBe("B 的"));
    a.controller.stop();
  });
});

describe("别的设备的改动照样收得到", () => {
  it.each(["before", "after"] as const)("正好夹在本机推送的那一刻（%s）⇒ 信号来了就补一轮", async (when) => {
    const { a, b, stream } = await openWithStream();
    a.hooks.send = async (request, next) => {
      if (request.method !== "PUT" || !request.url.includes("/v1/file")) return next();
      a.hooks.send = undefined;
      const pushFromB = async (): Promise<void> => {
        await b.write("n1.md", "B 改的");
        await b.sync();
      };
      if (when === "before") await pushFromB();
      const response = await next();
      if (when === "after") await pushFromB();
      return response;
    };
    await a.write("n0.md", "A 改的");
    await a.session.runner.request("local-write");
    expect(await a.read("n1.md")).toBe("1");

    stream.emit("change", await remoteCursor(a));
    await vi.waitFor(async () => expect(await a.read("n1.md")).toBe("B 改的"));
    a.controller.stop();
  });

  it("真实的事件流：自己保存只有一轮，另一台设备的改动几秒内收到", async () => {
    const { accountId, notebookId, b } = await world.pair();
    const a = await world.openDevice(accountId, notebookId, { openEventStream: openNodeEventStream });
    await a.write("a.md", "1");
    await a.sync();
    await a.sync();
    a.controller.start();
    await vi.waitFor(() => expect(a.logs.at(-1)).toContain("[sync] 连上后核对：已是最新"), { timeout: 10_000 });

    a.requests.length = 0;
    await a.write("a.md", "2");
    await a.session.runner.request("local-write");
    await vi.waitFor(() => expect(a.logs.at(-1)).toContain("不再同步"), { timeout: 10_000 });
    expect(a.requests).toEqual(ONE_PUSH_ROUND);

    await b.write("b.md", "B 的");
    await b.sync();
    await vi.waitFor(async () => expect(await a.read("b.md")).toBe("B 的"), { timeout: 10_000 });
    a.controller.stop();
  }, 30_000);

  it("一次推很多篇、事件分批滞后报来 ⇒ 之后改一篇仍然只有一轮", async () => {
    const { accountId, notebookId, b } = await world.pair();
    const a = await world.openDevice(accountId, notebookId, { openEventStream: openNodeEventStream });
    // 服务端一次最多报 100 条变更、每 2 秒一次：300 篇要分三批，后两批到的时候本机早就往前走了。
    for (let index = 0; index < 300; index += 1) await a.write(`n${index}.md`, `${index}`);
    a.controller.start();
    await vi.waitFor(() => expect(Object.keys(a.ledger.files)).toHaveLength(300), { timeout: 20_000 });
    await a.session.runner.exclusive(async () => undefined);
    a.requests.length = 0;
    await a.write("n0.md", "改");
    await a.session.runner.request("local-write");
    // 最后一批（改的这一篇）也报到了，才能断言「中间没有多跑」。
    await vi.waitFor(() => expect(a.logs.at(-1)).toMatch(/游标 303-.*不再同步/), { timeout: 20_000 });
    expect(a.requests.filter((request) => request === "GET /v1/changes")).toHaveLength(1);

    await b.sync();
    await b.write("b.md", "B 的");
    await b.sync();
    await vi.waitFor(async () => expect(await a.read("b.md")).toBe("B 的"), { timeout: 20_000 });
    a.controller.stop();
  }, 60_000);
});
