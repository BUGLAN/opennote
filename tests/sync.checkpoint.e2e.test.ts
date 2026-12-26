/**
 * 一轮同步进行中，另一台设备又推了东西 ⇒ 之后的同步必须能拿到。
 *
 * 检查点以前在推拉做完之后重新取「此刻」的游标，跳过了这段时间里别人推的改动：
 * 本机永远收不到它们，两边却都显示「已同步」。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeSyncWorld, type SyncWorld, type TestDevice } from "./twoDevices.test-helper";

let world: SyncWorld;
beforeAll(async () => {
  world = await makeSyncWorld();
});
afterAll(async () => {
  await world.close();
});

/** 设备第一次发出匹配的请求时插进一个动作（只插一次）。 */
function interruptOnce(device: TestDevice, when: "before" | "after", matches: (method: string, path: string) => boolean, action: () => Promise<void>): void {
  device.hooks.send = async (request, next) => {
    if (!matches(request.method, new URL(request.url).pathname)) return next();
    device.hooks.send = undefined;
    if (when === "before") {
      await action();
      return next();
    }
    const response = await next();
    await action();
    return response;
  };
}

async function snapshot(device: TestDevice): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const path of await device.files()) out[path] = await device.read(path);
  return out;
}

const isPush = (method: string, path: string): boolean => method === "PUT" && path === "/v1/file";

describe("同步途中别的设备推的改动不会漏掉", () => {
  it("B 正在下载时，A 又改了一篇、新建了一篇", async () => {
    const { a, b } = await world.pair();
    await a.write("a.md", "a1");
    await a.write("b.md", "b1");
    await a.sync();
    await b.sync();
    await a.write("a.md", "a2");
    await a.sync();

    interruptOnce(b, "after", (_method, path) => path.startsWith("/v1/file"), async () => {
      await a.write("b.md", "b2");
      await a.write("new.md", "新笔记");
      await a.sync();
    });
    await b.sync();
    await b.sync();

    expect(await snapshot(b)).toEqual({ "a.md": "a2", "b.md": "b2", "new.md": "新笔记" });
  });

  it("B 这一轮只推送、不拉取，A 恰好也推了", async () => {
    const { a, b } = await world.pair();
    await a.write("a.md", "a1");
    await a.sync();
    await b.sync();
    await b.write("fromB.md", "B 的");

    interruptOnce(b, "before", isPush, async () => {
      await a.write("a.md", "a2");
      await a.sync();
    });
    await b.sync();
    await b.sync();

    expect(await b.read("a.md")).toBe("a2");
  });

  it("新设备首次全量同步途中，A 改了、新建了、删了已经列过的条目", async () => {
    const { a, b } = await world.pair();
    for (let index = 0; index < 5; index += 1) await a.write(`n${index}.md`, `v1-${index}`);
    await a.sync();

    interruptOnce(b, "after", (_method, path) => path === "/v1/files", async () => {
      await a.write("n0.md", "A 的新版本");
      await a.write("late.md", "A 新建");
      await a.remove("n4.md");
      await a.sync();
    });
    await b.sync();
    await b.sync();

    expect(await snapshot(b)).toEqual(await snapshot(a));
    expect(await b.read("n0.md")).toBe("A 的新版本");
  });

  it("加密笔记本同样不漏", async () => {
    const { a, b } = await world.pair({ encRoot: new Uint8Array(32).fill(9) });
    await a.write("a.md", "a1");
    await a.sync();
    await b.sync();
    await b.write("fromB.md", "B 的");

    interruptOnce(b, "before", isPush, async () => {
      await a.write("a.md", "a2");
      await a.sync();
    });
    await b.sync();
    await b.sync();

    expect(await b.read("a.md")).toBe("a2");
  });

  it("两台同时编辑不同的笔记（随机交错）⇒ 每次都收敛", async () => {
    const { a, b } = await world.pair();
    for (let round = 1; round <= 6; round += 1) {
      await a.write("a.md", `a${round}`);
      await b.write("b.md", `b${round}`);
      await Promise.all([a.sync(), new Promise((resolve) => setTimeout(resolve, Math.random() * 6)).then(() => b.sync())]);
      await a.sync();
      await b.sync();
      const expected = { "a.md": `a${round}`, "b.md": `b${round}` };
      expect(await snapshot(a)).toEqual(expected);
      expect(await snapshot(b)).toEqual(expected);
    }
  });
});

describe("检查点的代价", () => {
  it("自己推上去的变更下一轮再看见一次：不列树、不重推；再下一轮什么都没有", async () => {
    const { a } = await world.pair();
    await a.write("a.md", "1");
    await a.sync();
    await a.write("a.md", "2");
    await a.sync();

    for (let round = 0; round < 2; round += 1) {
      a.requests.length = 0;
      const { result, status } = await a.sync();
      expect(a.requests).toEqual(["GET /v1/changes", "PUT /v1/checkpoint"]);
      expect(result).toMatchObject({ pushed: 0, pulled: 0, conflicts: [], pushConflicts: [] });
      expect(status.phase).toBe("idle");
    }
  });

  it("提交检查点失败 ⇒ 显示同步出错，但拉下来的照样刷新界面；恢复后接着同步", async () => {
    const { a, b } = await world.pair();
    await a.write("a.md", "1");
    await a.sync();

    b.hooks.send = async (request, next) =>
      new URL(request.url).pathname === "/v1/checkpoint"
        ? { status: 403, headers: {}, bytes: new TextEncoder().encode(JSON.stringify({ error: "不能为其他设备写检查点", code: "bad-request" })) }
        : next();
    const failed = await b.sync();
    expect(failed.result).toBeNull();
    expect(failed.status).toMatchObject({ phase: "error" });
    expect(await b.read("a.md")).toBe("1");
    expect(b.applied).toEqual(["a.md"]);
    expect(b.last()?.pulledPaths).toEqual(["a.md"]);

    b.hooks.send = undefined;
    expect((await b.sync()).status).toMatchObject({ phase: "idle", conflicts: 0 });
  });
});
