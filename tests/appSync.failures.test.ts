/**
 * 接入失败、账本写不进磁盘：界面（状态栏 / 设置页读的那份 `SyncStatus`）必须说出来，恢复后自己消失。
 *
 * 走生产装配（`appSync.ts`）+ 真实 HTTP 服务端 + 真实磁盘；只替掉账号模块（登录 / 列云端笔记本）。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const account = vi.hoisted(() => ({
  credentials: null as null | { server: string; token: string; accountId: string; email: string; deviceName: string },
  remoteNotebooks: (async () => []) as () => Promise<unknown[]>,
  deviceId: "",
}));
// 检查点只许写自己那台设备的：设备号要和令牌绑的一致。
vi.mock("../src/sync/device", async (original) => ({ ...(await original<object>()), getDeviceId: () => account.deviceId }));
vi.mock("../src/sync/account", () => ({
  createRemoteNotebook: async () => {
    throw new Error("这组用例不新建云端笔记本");
  },
  currentCredentials: () => account.credentials,
  currentEncRoot: () => null,
  devicePlatform: () => "desktop",
  loadAccount: async () => undefined,
  onAccountChange: () => () => undefined,
  remoteNotebooks: () => account.remoteNotebooks(),
  reportSessionProblem: () => undefined,
}));

import { closeWorkspaceSync, manualSync, openWorkspaceSync, syncStatusBarInfo, syncUiStore } from "../src/sync/appSync";
import { loadSyncHistory, syncHistoryStore } from "../src/sync/history";
import { SyncApiError } from "../src/sync/syncApi";
import { makeSyncWorld, type SyncWorld, type TestDevice } from "./twoDevices.test-helper";

let world: SyncWorld;
/** 只借它的磁盘（`backend` / `hooks`）和令牌，同步由 `appSync.ts` 自己接。 */
let device: TestDevice;
let notebookId = "";

beforeAll(async () => {
  world = await makeSyncWorld();
});
afterAll(() => world.close());

beforeEach(async () => {
  const pair = await world.pair();
  device = pair.a;
  notebookId = pair.notebookId;
  account.deviceId = device.deviceId;
  await device.write("a.md", "# A");
  account.credentials = { server: world.baseUrl, token: device.authToken, accountId: pair.accountId, email: "a@example.test", deviceName: "d" };
  account.remoteNotebooks = async () => [{ notebookId, name: "笔记", role: "owner", cryptoMode: "none" }];
  vi.stubGlobal("EventSource", class {
    constructor() {
      throw new Error("这组用例不用实时流");
    }
  });
});

afterEach(async () => {
  vi.useRealTimers();
  await closeWorkspaceSync();
  vi.unstubAllGlobals();
});

const open = (boundTo: string) =>
  openWorkspaceSync(
    {
      id: device.root,
      name: "笔记",
      kind: "node",
      location: device.root,
      addedAt: 1,
      lastOpenedAt: 1,
      sync: { enabled: true, baseUrl: world.baseUrl, notebookId: boundTo, cryptoMode: "none", accountRef: account.credentials!.accountId },
    },
    device.backend,
  );

const failLedgerWrites = () => {
  device.hooks.onWrite = (path) => {
    if (path.endsWith("sync.json")) throw new Error("ENOSPC: no space left on device");
  };
};

const bar = () => syncStatusBarInfo(syncUiStore.get(), true);

describe("接入失败", () => {
  it("连不上服务器 ⇒ 离线并带原因；点「现在重试」接上后消失", async () => {
    account.remoteNotebooks = async () => {
      throw new SyncApiError(0, "连不上 notes.example.com：fetch failed", "network");
    };
    await open("");
    expect(syncUiStore.get().status).toMatchObject({ phase: "offline", error: "连不上 notes.example.com：fetch failed" });
    expect(bar()).toMatchObject({ tone: "warn", label: "离线" });

    account.remoteNotebooks = async () => [{ notebookId, name: "笔记", role: "owner", cryptoMode: "none" }];
    expect(await manualSync()).not.toBeNull();
    expect(syncUiStore.get().status?.phase).toBe("idle");
    expect(bar()).toBeNull();
  });

  it("服务端出错 ⇒ 同步失败并带原因；关掉笔记本后不留给下一个", async () => {
    account.remoteNotebooks = async () => {
      throw new SyncApiError(500, "同步服务出错了（500），稍后再试", "server");
    };
    await open("");
    expect(bar()).toMatchObject({ tone: "error", label: "同步失败" });
    expect(bar()?.title).toContain("同步服务出错了（500）");
    await closeWorkspaceSync();
    expect(syncUiStore.get().status).toBeNull();
  });

  it("重试时变成「可预期的跳过」⇒ 只说跳过的原因，之前的失败撤下", async () => {
    account.remoteNotebooks = async () => {
      throw new Error("连不上");
    };
    await open("");
    expect(syncUiStore.get().status?.phase).toBe("error");
    account.credentials = null;
    await manualSync();
    expect(syncUiStore.get()).toMatchObject({ reason: "signed-out", status: null });
  });
});

describe("账本写不进磁盘", () => {
  it("同步成功但账本没存下来 ⇒ 同步失败并带原因，也进「最近同步」；写得进去之后自己消失", async () => {
    await open(notebookId);
    await manualSync();
    expect(bar()).toBeNull();

    // 没有要推的：这一轮本身成功，只有账本没存下来。
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    failLedgerWrites();
    expect(await manualSync()).not.toBeNull();
    await vi.waitFor(() => expect(bar()).toMatchObject({ tone: "error", label: "同步失败" }));
    const message = "同步记录没存下来：ENOSPC: no space left on device";
    expect(syncUiStore.get().status).toMatchObject({ phase: "error", error: message });
    loadSyncHistory(notebookId);
    expect(syncHistoryStore.get()[notebookId]?.[0]).toMatchObject({ kind: "error", message });

    device.hooks.onWrite = undefined;
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(bar()).toBeNull());
    expect(syncUiStore.get().status?.phase).toBe("idle");
  });

  it("推送前存不下账本而停下的那一轮，磁盘腾出空间后自动补跑", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    failLedgerWrites();
    await open(notebookId);
    expect(await manualSync()).toBeNull();
    expect(bar()).toMatchObject({ tone: "error", label: "同步失败" });
    expect(bar()?.title).toContain("ENOSPC");

    device.hooks.onWrite = undefined;
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(syncUiStore.get().last?.pushed).toBe(1));
    await vi.waitFor(() => expect(bar()).toBeNull());
    // 这一轮收尾还会再写一次账本；测试磁盘不是原子写，正写着的时候读到的是空的。
    await vi.waitFor(async () => expect(await device.read(".opennote/sync.json")).toContain("a.md"));
  });
});
