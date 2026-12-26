/** 批量上传：分批、逐条结果、整批失败时怎么拆、服务端太旧时怎么说。 */
import { describe, expect, it } from "vitest";
import { idForPath, pathFromLegacyId } from "../../shared/paths";
import { sha256HexForTests as sha256Hex } from "./crypto";
import { PULL_BATCH_SIZE, PULL_SINGLE_BYTES, PUSH_BATCH_MIN } from "./batching";
import { enc, memoryDisk, openApp } from "./memoryDevice.test-helper";
import { SyncProviderError, type ProviderPutInput, type ProviderPutOutcome, type SyncProvider } from "./provider-types";
import { createMemoryProvider, type MemoryProvider } from "./providers/memory";
import { createOpenNoteProvider } from "./providers/opennote";

type Batching = SyncProvider & { batches: string[][]; singles: string[] };

/** 有批量写的远端；`answer` 可以让某一条、或整批失败。 */
function batching(memory: MemoryProvider, answer: { item?: (path: string) => SyncProviderError | null; batch?: (paths: string[]) => SyncProviderError | null } = {}): Batching {
  const batches: string[][] = [];
  const singles: string[] = [];
  return {
    ...memory,
    batches,
    singles,
    put: async (input: ProviderPutInput) => {
      const path = pathFromLegacyId(input.did)!;
      singles.push(path);
      const error = answer.item?.(path) ?? null;
      if (error !== null) throw error;
      return memory.put(input);
    },
    putMany: async (inputs: ProviderPutInput[]) => {
      const paths = inputs.map((input) => pathFromLegacyId(input.did)!);
      batches.push(paths);
      const whole = answer.batch?.(paths) ?? null;
      if (whole !== null) throw whole;
      const out: ProviderPutOutcome[] = [];
      for (const [index, input] of inputs.entries()) {
        const error = answer.item?.(paths[index]!) ?? null;
        out.push(error === null ? await memory.put(input) : { error });
      }
      return out;
    },
  };
}

const fill = (disk: ReturnType<typeof memoryDisk>, count: number): string[] => {
  const paths = Array.from({ length: count }, (_, index) => `n${String(index).padStart(4, "0")}.md`);
  for (const path of paths) disk.files.set(path, enc(path));
  return paths;
};
const remotePaths = (memory: MemoryProvider): string[] => Object.keys(memory.snapshot()).map((did) => pathFromLegacyId(did)!).sort();

describe("批量上传", () => {
  it("1000 篇 = 20 个请求，账本逐条记好", async () => {
    const disk = memoryDisk();
    const paths = fill(disk, 1000);
    const memory = createMemoryProvider();
    const provider = batching(memory);
    const app = await openApp(disk, provider);
    const { result } = await app.sync();
    expect(result?.pushed).toBe(1000);
    expect(provider.batches).toHaveLength(1000 / PULL_BATCH_SIZE);
    expect(provider.singles).toEqual([]);
    expect(remotePaths(memory)).toEqual(paths);
    expect(app.ledger.files["n0999.md"]?.remoteHash).toBe(sha256Hex(enc("n0999.md")));
    expect(app.ledger.pendingPushes).toBeUndefined();
  });

  it("只有几篇时照旧一篇一个请求；大文件不进批量", async () => {
    const disk = memoryDisk();
    fill(disk, PUSH_BATCH_MIN);
    const memory = createMemoryProvider();
    const provider = batching(memory);
    const app = await openApp(disk, provider);
    await app.sync();
    expect(provider.batches).toEqual([]);
    expect(provider.singles).toHaveLength(PUSH_BATCH_MIN);

    fill(disk, 20);
    disk.files.set("大.bin", new Uint8Array(PULL_SINGLE_BYTES + 1));
    await app.sync();
    expect(provider.batches.flat()).toHaveLength(20 - PUSH_BATCH_MIN);
    expect(provider.singles.at(-1)).toBe("大.bin");
  });

  it("一批里有冲突、超限、不合法：其余照常，各自进各自的清单", async () => {
    const disk = memoryDisk();
    fill(disk, 10);
    const memory = createMemoryProvider();
    // 列树之后、写之前别人先建了 n0003。
    const provider = batching(memory, {
      item: (path) =>
        path === "n0001.md" ? new SyncProviderError("quota", "空间已满", 413, "quota")
        : path === "n0002.md" ? new SyncProviderError("rejected", "名字不行", 400)
        : null,
      batch: () => {
        memory.seed(idForPath("n0003.md"), sha256Hex(enc("别人的")), enc("别人的"));
        return null;
      },
    });
    const { result, conflicts } = await (await openApp(disk, provider)).sync();
    expect(result?.pushed).toBe(7);
    expect(result?.rejectedPushes).toMatchObject([{ path: "n0001.md", reason: "quota" }]);
    expect(result?.failures).toMatchObject([{ path: "n0002.md", stage: "push" }]);
    expect(conflicts).toMatchObject([{ path: "n0003.md", kind: "both-modified" }]);
    expect(memory.snapshot()[idForPath("n0003.md")]).toBe(sha256Hex(enc("别人的")));
  });

  it("整批太大：对半拆，拆到单条走单条接口", async () => {
    const disk = memoryDisk();
    fill(disk, 8);
    const memory = createMemoryProvider();
    const provider = batching(memory, { batch: (paths) => (paths.length > 2 ? new SyncProviderError("quota", "太大", 413, "too-large") : null) });
    const { result } = await (await openApp(disk, provider)).sync();
    expect(result?.pushed).toBe(8);
    expect(provider.batches.map((batch) => batch.length)).toEqual([8, 4, 2, 2, 4, 2, 2]);
  });

  it("同一批里一条 5xx：这一轮报错，但已经写成的都记进账本，下一轮只补没写成的", async () => {
    const disk = memoryDisk();
    fill(disk, 10);
    const memory = createMemoryProvider();
    let broken = true;
    const provider = batching(memory, { item: (path) => (broken && path === "n0004.md" ? new SyncProviderError("server", "CouchDB 500", 500) : null) });
    const app = await openApp(disk, provider);
    expect((await app.sync()).status).toMatchObject({ phase: "error", error: "CouchDB 500" });
    expect(Object.keys(app.ledger.files)).toHaveLength(9);
    broken = false;
    expect((await app.sync()).conflicts).toEqual([]);
    expect(provider.singles).toEqual(["n0004.md"]);
    expect(remotePaths(memory)).toHaveLength(10);
  });

  it("响应丢了、接着改：不和自己冲突", async () => {
    const disk = memoryDisk();
    fill(disk, 10);
    const memory = createMemoryProvider();
    const provider = batching(memory);
    const putMany = provider.putMany!;
    provider.putMany = async (inputs) => {
      await putMany(inputs);
      throw new SyncProviderError("network", "socket hang up");
    };
    const app = await openApp(disk, provider);
    await app.sync();
    provider.putMany = putMany;
    for (const path of disk.files.keys()) if (path.startsWith("n")) disk.files.set(path, enc(`${path} 改`));
    expect((await app.sync()).conflicts).toEqual([]);
    expect(memory.snapshot()[idForPath("n0000.md")]).toBe(sha256Hex(enc("n0000.md 改")));
  });

  it("只读成员：一个请求就知道结果，不逐条再问", async () => {
    const disk = memoryDisk();
    fill(disk, 10);
    const memory = createMemoryProvider();
    const provider = batching(memory, { batch: () => new SyncProviderError("forbidden", "只读成员不能写入", 403) });
    const { result } = await (await openApp(disk, provider)).sync();
    expect(result?.failures).toHaveLength(10);
    expect(provider.singles).toEqual([]);
  });
});

describe("服务端没有批量接口", () => {
  const provider = (tree: number) =>
    createOpenNoteProvider({
      baseUrl: "http://x.test", notebookId: "nb", authToken: "t", cryptoMode: "none", maxRetries: 0, requestsPerSecond: 0,
      send: async (request) => {
        const status = request.method === "PUT" ? 404 : tree;
        const body = status === 200 ? { cursor: "1", truncated: false, files: [] } : { error: "不存在", code: "not-found" };
        return { status, headers: {}, bytes: enc(JSON.stringify(body)) };
      },
    });
  const input = { did: idForPath("a.md"), bytes: enc("1"), hash: sha256Hex(enc("1")), baseHash: null };

  it("明确说版本不匹配", async () => {
    await expect(provider(200).putMany([input])).rejects.toMatchObject({ code: "protocol", message: expect.stringContaining("版本太旧") });
  });

  it("其实是笔记本不在了：照原样报，不误说成版本问题", async () => {
    await expect(provider(404).putMany([input])).rejects.toMatchObject({ code: "not-found" });
  });
});
