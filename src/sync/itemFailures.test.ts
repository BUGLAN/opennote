/**
 * 「单个文件出错只影响它自己」。
 *
 * 每一条都同时看三件事：别的文件两个方向都照常、出错的那一个在清单里带着原因、恢复后自动消失。
 */
import { describe, expect, it } from "vitest";
import { idForPath, pathFromLegacyId } from "../../shared/paths";
import type { FileSystemBackend } from "../fs/types";
import { sha256HexForTests as sha256Hex } from "./crypto";
import { createMemoryCursorStore } from "./cursor";
import { codeForStatus } from "./http";
import { enc, memoryDisk, openApp, type Disk } from "./memoryDevice.test-helper";
import { SyncProviderError, type SyncProvider } from "./provider-types";
import { createMemoryProvider, type MemoryProvider } from "./providers/memory";
import { isRetryableFailure } from "./runner";
import { resolveConflictWithLocal } from "./resolution";
import { syncStatusBarInfo } from "./statusBar";
import type { SyncUiState } from "./appSync";

const seed = (provider: MemoryProvider, path: string, text: string): void => provider.seed(idForPath(path), sha256Hex(enc(text)), enc(text));
const remotePaths = (provider: MemoryProvider): string[] => Object.keys(provider.snapshot()).map((did) => pathFromLegacyId(did)!).sort();
const text = (disk: Disk, path: string): string | null => {
  const bytes = disk.files.get(path);
  return bytes === undefined ? null : new TextDecoder().decode(bytes);
};

/** 某些操作会失败的磁盘；`fail` 里现在有什么就让什么失败。 */
function flakyDisk(): Disk & { fail: Set<string> } {
  const disk = memoryDisk();
  const fail = new Set<string>();
  const guard = (operation: string, path: string): void => {
    if (fail.has(`${operation} ${path}`)) throw new Error(`EPERM: ${operation} '${path}'`);
  };
  const inner = disk.backend;
  const backend = {
    ...inner,
    readBytes: async (path: string) => (guard("read", path), inner.readBytes(path)),
    writeBytes: async (path: string, bytes: Uint8Array) => (guard("write", path), inner.writeBytes(path, bytes)),
    move: async (from: string, to: string) => (guard("move", from), inner.move(from, to)),
  } as FileSystemBackend;
  return { files: disk.files, backend, fail };
}

/** 像真服务端那样按名字拒收。 */
function rejecting(provider: MemoryProvider, refuse: (path: string) => SyncProviderError | null): SyncProvider & { puts: string[] } {
  const puts: string[] = [];
  return {
    ...provider,
    puts,
    put: async (input: Parameters<SyncProvider["put"]>[0]) => {
      const path = pathFromLegacyId(input.did)!;
      puts.push(path);
      const error = refuse(path);
      if (error !== null) throw error;
      return provider.put(input);
    },
  };
}

async function synced(disk: Disk, memory: MemoryProvider, provider: SyncProvider = memory) {
  const app = await openApp(disk, provider, { cursorStore: createMemoryCursorStore() });
  disk.files.set("ok.md", enc("1"));
  await app.sync();
  return app;
}

describe("推送这一侧", () => {
  it("服务端不收这个名字（400）：其余照常双向同步，内容没变不重传，改了名就好", async () => {
    const disk = memoryDisk();
    const memory = createMemoryProvider();
    const provider = rejecting(memory, (path) => (path.includes(":") ? new SyncProviderError("rejected", "路径不能包含冒号", 400, "bad-request") : null));
    const app = await synced(disk, memory, provider);
    disk.files.set("2026:12:21.md", enc("日记"));
    disk.files.set("ok.md", enc("2"));
    disk.files.set("zz.md", enc("新"));
    seed(memory, "别人的.md", "b");

    const first = await app.sync();
    expect(first.status).toMatchObject({ phase: "idle", conflicts: 0 });
    expect(first.result?.failures).toMatchObject([{ path: "2026:12:21.md", stage: "push", message: "路径不能包含冒号" }]);
    expect(remotePaths(memory)).toEqual(["ok.md", "zz.md", "别人的.md"]);
    expect(text(disk, "别人的.md")).toBe("b");

    // 下一轮仍然列着，但不再把同样的字节传一遍。
    const attempts = provider.puts.length;
    expect((await app.sync()).result?.failures).toHaveLength(1);
    expect(provider.puts).toHaveLength(attempts);

    disk.files.set("2026-12-21.md", disk.files.get("2026:12:21.md")!);
    disk.files.delete("2026:12:21.md");
    expect((await app.sync()).result?.failures).toEqual([]);
    expect(remotePaths(memory)).toContain("2026-12-21.md");
  });

  it("只读成员改了一个字（403）：照样收得到别人的更新", async () => {
    const disk = memoryDisk();
    const memory = createMemoryProvider();
    seed(memory, "a.md", "1");
    seed(memory, "b.md", "1");
    const viewer = rejecting(memory, () => new SyncProviderError("forbidden", "只读成员不能写入", 403));
    const app = await openApp(disk, viewer, { cursorStore: createMemoryCursorStore() });
    await app.sync();
    disk.files.set("a.md", enc("手滑"));
    await app.sync();
    seed(memory, "b.md", "2");
    const { result } = await app.sync();
    expect(text(disk, "b.md")).toBe("2");
    expect(result?.failures).toMatchObject([{ path: "a.md", stage: "push", message: "只读成员不能写入" }]);
  });

  it("断网、要重新登录仍然终止整轮", async () => {
    for (const code of ["network", "server", "signed-out", "not-found"] as const) {
      const disk = memoryDisk();
      const memory = createMemoryProvider();
      const app = await openApp(disk, rejecting(memory, () => new SyncProviderError(code, "不行")));
      disk.files.set("a.md", enc("1"));
      expect((await app.sync()).result).toBeNull();
    }
  });
});

describe("本机读不出来的文件", () => {
  it("其余照常；它不会被当成删了，恢复后补上", async () => {
    const disk = flakyDisk();
    const memory = createMemoryProvider();
    const app = await synced(disk, memory);
    disk.files.set("secret.md", enc("1"));
    await app.sync();

    disk.fail.add("read secret.md");
    disk.files.set("ok.md", enc("2"));
    seed(memory, "别人的.md", "b");
    const { result } = await app.sync();
    expect(result?.failures).toMatchObject([{ path: "secret.md", stage: "read", retryable: true }]);
    expect(memory.tombstones()).toEqual([]);
    expect(text(disk, "别人的.md")).toBe("b");
    expect(memory.snapshot()[idForPath("ok.md")]).toBe(sha256Hex(enc("2")));
    expect(await app.session.hasLocalChanges()).toBe(false);

    disk.fail.clear();
    expect((await app.sync()).result?.failures).toEqual([]);
  });

  it("读不出来期间云端改了它：先不覆盖，恢复后照常拉下来", async () => {
    const disk = flakyDisk();
    const memory = createMemoryProvider();
    const app = await synced(disk, memory);
    disk.fail.add("read ok.md");
    seed(memory, "ok.md", "云端新版");
    await app.sync();
    expect(text(disk, "ok.md")).toBe("1");
    disk.fail.clear();
    await app.sync();
    expect(text(disk, "ok.md")).toBe("云端新版");
  });

  it("名字里有反斜杠：不会被当成另一个目录里的文件", async () => {
    const disk = memoryDisk();
    const memory = createMemoryProvider();
    const app = await synced(disk, memory);
    disk.files.set("a\\b.md", enc("x"));
    disk.files.set("zz.md", enc("z"));
    const { result } = await app.sync();
    expect(result?.failures).toMatchObject([{ path: "a\\b.md", stage: "read" }]);
    expect(remotePaths(memory)).toEqual(["ok.md", "zz.md"]);
  });

  it("因为名字不合法而读不出来（浏览器笔记本里带冒号的名字）：不自动重试", async () => {
    const disk = flakyDisk();
    const app = await openApp(disk, createMemoryProvider());
    disk.files.set("14:30.md", enc("x"));
    disk.fail.add("read 14:30.md");
    expect((await app.sync()).result?.failures).toMatchObject([{ path: "14:30.md", stage: "read", retryable: false }]);
  });

  it("冲突点「用我的」时读不出来：报错，不能把云端那份删掉", async () => {
    const disk = flakyDisk();
    const memory = createMemoryProvider();
    const app = await synced(disk, memory);
    disk.fail.add("read ok.md");
    expect(await resolveConflictWithLocal(app.session, "ok.md")).toMatchObject({ ok: false, error: expect.stringContaining("读不出来") });
    expect(memory.tombstones()).toEqual([]);
  });
});

describe("拉取这一侧", () => {
  it("写不进本机：其余照常，游标不前进，恢复后补上", async () => {
    const disk = flakyDisk();
    const memory = createMemoryProvider();
    const cursorStore = createMemoryCursorStore();
    const app = await openApp(disk, memory, { cursorStore });
    seed(memory, "a.md", "1");
    await app.sync();

    disk.fail.add("write bad.md");
    seed(memory, "bad.md", "x");
    seed(memory, "a.md", "2");
    seed(memory, "zz.md", "z");
    const { result } = await app.sync();
    expect(result?.failures).toMatchObject([{ path: "bad.md", stage: "pull", retryable: true }]);
    expect(result?.checkpoint).toBeNull();
    expect(text(disk, "a.md")).toBe("2");
    expect(text(disk, "zz.md")).toBe("z");

    disk.fail.clear();
    const next = await app.sync();
    expect(next.result?.failures).toEqual([]);
    expect(next.result?.checkpoint).not.toBeNull();
    expect(text(disk, "bad.md")).toBe("x");
  });

  it("本机删除失败一次：说出来，下一轮补删，之后再写同名文件不冲突", async () => {
    const disk = flakyDisk();
    const memory = createMemoryProvider();
    const app = await synced(disk, memory);
    disk.files.set("a.md", enc("1"));
    await app.sync();
    await memory.delete({ did: idForPath("a.md"), baseHash: sha256Hex(enc("1")) });

    disk.fail.add("move a.md");
    expect((await app.sync()).result?.failures).toMatchObject([{ path: "a.md", stage: "delete-local" }]);
    expect(text(disk, "a.md")).toBe("1");

    disk.fail.clear();
    expect((await app.sync()).result?.failures).toEqual([]);
    expect(text(disk, "a.md")).toBeNull();
    disk.files.set("a.md", enc("又写"));
    expect((await app.sync()).conflicts).toEqual([]);
  });
});

describe("分类和显示", () => {
  it("400 不是服务端错误：不会无限重试", () => {
    expect(codeForStatus(400)).toBe("rejected");
    expect(codeForStatus(500)).toBe("server");
    expect(isRetryableFailure(new SyncProviderError(codeForStatus(400), "path 不合法", 400))).toBe(false);
  });

  it("状态栏说出有几个文件没同步，悬浮里是文件名和原因", () => {
    const state = {
      phase: "attached",
      reason: null,
      status: { phase: "idle", lastSyncedAt: 1, conflicts: 0 },
      last: { suspendedDeletes: 0, failures: [{ path: "a.md", stage: "push", message: "只读成员不能写入", retryable: false }] },
      logs: [],
    } as unknown as SyncUiState;
    expect(syncStatusBarInfo(state, true)).toEqual({ tone: "warn", label: "1 个文件没同步", title: "a.md：没有上传（只读成员不能写入）" });
  });
});
