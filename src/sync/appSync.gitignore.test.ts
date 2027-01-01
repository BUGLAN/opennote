/**
 * 根 `.gitignore` 读不出来 / 解析失败时停着；改好之后自己重新接上（opennote/main#119）。
 *
 * 绑定、attach、会话、引擎都是真的，只有远端、账号和磁盘是内存替身。
 * 别的程序改文件 = 直接改 `disk`，再发一次库层监听到变化时发的通知（`fs/writeLog.ts`）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRecord } from "../data/workspaces";
import type { FileSystemBackend } from "../fs/types";
import { createMemoryProvider, type MemoryProvider } from "./providers/memory";
import { fakeChannels, fakeLocks } from "./tabLockTestHarness";

const SERVER = "http://sync.test";
const h = vi.hoisted(() => ({ provider: null as unknown, platform: "desktop", signedIn: true, unlocked: true, attaches: 0, accountChanged: [] as (() => void)[] }));
vi.mock("./account", () => ({
  createRemoteNotebook: async () => { throw new Error("用不到"); },
  currentCredentials: () => (h.signedIn ? { server: "http://sync.test", token: "t", accountId: "x" } : null),
  currentEncRoot: () => null,
  devicePlatform: () => h.platform,
  loadAccount: async () => undefined,
  onAccountChange: (listener: () => void) => void h.accountChanged.push(listener),
  remoteNotebooks: async () => [],
  reportSessionProblem: () => undefined,
}));
vi.mock("./attach", async (original) => {
  const real = await original<typeof import("./attach")>();
  return {
    ...real,
    attachWorkspaceSync: (options: Parameters<typeof real.attachWorkspaceSync>[0]) => {
      h.attaches += 1;
      return real.attachWorkspaceSync({ ...options, provider: h.provider as never, realtime: false, deviceId: "0".repeat(32) });
    },
  };
});
vi.mock("../data/library", () => ({ applyExternalPaths: async () => undefined, flushUnsaved: async () => undefined }));

/** 编译不出来的一行（第 2 行）；`build/` 是好的。 */
const BROKEN = "build/\n\\\\(\n";
const FIXED = "build/\n";
const DENIED = "没有权限访问：.gitignore";

let provider: MemoryProvider;
let counter = 0;
let closers: (() => Promise<void>)[] = [];

async function openTab(options: { disk: Disk; sync?: object; locks?: ReturnType<typeof fakeLocks>; channels?: ReturnType<typeof fakeChannels> }) {
  vi.resetModules();
  const [app, tabLock, writeLog, { observeWrites }, history] = await Promise.all([
    import("./appSync"), import("./tabLock"), import("../fs/writeLog"), import("../fs/writeObserver"), import("./history"),
  ]);
  tabLock.setTabLockEnvForTests({ locks: options.locks ?? null, createChannel: options.channels ?? null });
  const phases: string[] = [];
  app.syncUiStore.subscribe(() => {
    const { phase } = app.syncUiStore.get();
    if (phases.at(-1) !== phase) phases.push(phase);
  });
  const backend = observeWrites(options.disk.backend);
  const record = {
    id: "w", name: "w", kind: "opfs", location: `gitignore-${counter}`, addedAt: 1, lastOpenedAt: 1,
    sync: { enabled: true, baseUrl: SERVER, notebookId: "11111111-2222-4333-8444-555555555555", cryptoMode: "none", accountRef: "x", ...options.sync },
  } as unknown as WorkspaceRecord;
  await app.openWorkspaceSync(record, backend);
  closers.push(() => app.closeWorkspaceSync());
  return {
    app, backend, phases, record,
    ui: () => app.syncUiStore.get(),
    changed: (path = ".gitignore") => writeLog.reportWorkspaceWrite({ paths: [path], content: true }),
    changedSomewhere: () => writeLog.reportUnknownWorkspaceWrite(),
    history: () => Object.values(history.syncHistoryStore.get()).flat(),
    key: tabLock.syncLockKey(record),
    tabLock,
  };
}

/** 内存磁盘；`denied` 时 `.gitignore` 读不出来。 */
interface Disk { backend: FileSystemBackend; seed(path: string, text: string): void; drop(path: string): void; denied: boolean; gone: boolean }
async function createDisk(gitignore: string | null): Promise<Disk> {
  const { MemoryBackend } = await import("../lib/clip/testing/memoryBackend");
  const memory = new MemoryBackend();
  const disk: Disk = {
    backend: memory,
    seed: (path, text) => memory.seed(path, text),
    drop: (path) => void memory.files.delete(path),
    denied: false,
    gone: false,
  };
  const readText = memory.readText.bind(memory);
  memory.readText = async (path) => {
    if (disk.gone) throw new Error(`找不到：${path}`);
    if (path === ".gitignore" && disk.denied) throw new Error(DENIED);
    return readText(path);
  };
  const list = memory.list.bind(memory);
  memory.list = async (path) => {
    if (disk.gone) throw new Error(`找不到：${path}`);
    return list(path);
  };
  disk.seed("a.md", "一篇笔记");
  disk.seed("build/out.md", "构建产物");
  if (gitignore !== null) disk.seed(".gitignore", gitignore);
  return disk;
}

const pushed = async (): Promise<number> => (await provider.tree()).entries.length;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  counter += 1;
  provider = createMemoryProvider();
  Object.assign(h, { provider, platform: "desktop", signedIn: true, attaches: 0, accountChanged: [] });
});
afterEach(async () => {
  for (const close of closers.reverse()) await close();
  closers = [];
});

describe("停着的时候", () => {
  it("解析失败：原因带着第几行", async () => {
    const tab = await openTab({ disk: await createDisk(BROKEN) });
    expect(tab.ui()).toMatchObject({ phase: "skipped", reason: "gitignore-invalid", message: "第 2 行「\\\\(」" });
    expect(await pushed()).toBe(0);
  });

  it("读不出来：原因是读的时候报的那句", async () => {
    const disk = await createDisk(FIXED);
    disk.denied = true;
    const tab = await openTab({ disk });
    expect(tab.ui()).toMatchObject({ phase: "skipped", reason: "gitignore-unreadable", message: DENIED });
    expect(await pushed()).toBe(0);
  });

  it("改了还是坏的：继续停着，不重新接、不进「最近同步」；报错跟着变", async () => {
    const disk = await createDisk(BROKEN);
    const tab = await openTab({ disk });
    const before = { attaches: h.attaches, phases: tab.phases.length };
    for (let index = 0; index < 5; index += 1) {
      disk.seed(".gitignore", `${"#\n".repeat(index)}${BROKEN}`);
      tab.changed();
      tab.changedSomewhere();
    }
    await vi.waitFor(() => expect(tab.ui().message).toBe("第 6 行「\\\\(」"));
    disk.denied = true;
    tab.changed();
    await vi.waitFor(() => expect(tab.ui()).toMatchObject({ reason: "gitignore-unreadable", message: DENIED }));
    expect({ attaches: h.attaches, phases: tab.phases.length }).toEqual(before);
    expect(tab.history()).toEqual([]);
  });

  it("点「现在重试」：还坏着就继续停着，好了就接上", async () => {
    const disk = await createDisk(BROKEN);
    const tab = await openTab({ disk });
    await tab.app.manualSync();
    expect(tab.ui()).toMatchObject({ phase: "skipped", reason: "gitignore-invalid" });
    disk.seed(".gitignore", FIXED);
    await tab.app.manualSync();
    expect(tab.ui()).toMatchObject({ phase: "attached", reason: null, message: null });
    await vi.waitFor(async () => expect(await pushed()).toBe(1));
  });
});

describe("改好之后自己接上", () => {
  it.each([
    ["应用里改的", async (tab: Tab) => tab.backend.writeText(".gitignore", FIXED)],
    ["别的程序改的，监听到了路径", async (tab: Tab, disk: Disk) => { disk.seed(".gitignore", FIXED); tab.changed(); }],
    ["别的程序改的，不知道是哪个文件（回到窗口时重扫）", async (tab: Tab, disk: Disk) => { disk.seed(".gitignore", FIXED); tab.changedSomewhere(); }],
  ])("%s", async (_name, fix) => {
    const disk = await createDisk(BROKEN);
    const tab = await openTab({ disk });
    await fix(tab, disk);
    await vi.waitFor(async () => expect(await pushed()).toBe(1));
    expect(tab.ui()).toMatchObject({ phase: "attached", reason: null, message: null });
    // 只有 a.md：`build/` 仍然被忽略。
    await vi.waitFor(() => expect(tab.ui().status?.phase).toBe("idle"));
    expect(await pushed()).toBe(1);
  });

  it("读得出来了", async () => {
    const disk = await createDisk(FIXED);
    disk.denied = true;
    const tab = await openTab({ disk });
    disk.denied = false;
    tab.changed();
    await vi.waitFor(async () => expect(await pushed()).toBe(1));
  });

  it("桌面版只改了权限、文件监听没报：回到窗口时接上，之后不再听", async () => {
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    try {
      const disk = await createDisk(FIXED);
      disk.denied = true;
      const tab = await openTab({ disk });
      page.dispatchEvent(new Event("focus"));
      await pause(50);
      expect(tab.ui().reason).toBe("gitignore-unreadable");
      disk.denied = false;
      page.dispatchEvent(new Event("focus"));
      await vi.waitFor(async () => expect(await pushed()).toBe(1));
      page.dispatchEvent(new Event("focus"));
      await pause(50);
      expect(h.attaches).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("正在接的时候改好的，也不会漏掉", async () => {
    const disk = await createDisk(BROKEN);
    const readText = disk.backend.readText.bind(disk.backend);
    let release: () => void = () => undefined;
    let held = false;
    disk.backend.readText = async (path) => {
      const text = await readText(path);
      if (path === ".gitignore" && !held) {
        held = true;
        await new Promise<void>((resolve) => (release = resolve));
      }
      return text;
    };
    const opening = openTab({ disk });
    await vi.waitFor(() => expect(held).toBe(true));
    disk.seed(".gitignore", FIXED);
    const { reportWorkspaceWrite } = await import("../fs/writeLog");
    reportWorkspaceWrite({ paths: [".gitignore"], content: true });
    release();
    await opening;
    await vi.waitFor(async () => expect(await pushed()).toBe(1));
  });

  it("删掉 .gitignore 也算：确认真的没了才接上", async () => {
    const disk = await createDisk(BROKEN);
    const tab = await openTab({ disk });
    disk.drop(".gitignore");
    tab.changed();
    await vi.waitFor(async () => expect(await pushed()).toBe(2));
  });
});

describe("不能退化成「没有 .gitignore」", () => {
  it("别的程序先清空（或先删掉）再写：中间那一下不算数", async () => {
    const disk = await createDisk(BROKEN);
    const tab = await openTab({ disk });
    // 假时钟：要在「没了」的那 1 秒确认期里写回来，真等的话机器忙时会错过。
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      disk.drop(".gitignore");
      tab.changed();
      await vi.advanceTimersByTimeAsync(300);
      disk.seed(".gitignore", BROKEN);
      tab.changed();
      await vi.advanceTimersByTimeAsync(1200);
    } finally {
      vi.useRealTimers();
    }
    expect(tab.ui()).toMatchObject({ phase: "skipped", reason: "gitignore-invalid" });
    expect(await pushed()).toBe(0);
  });

  it("整个文件夹都读不到了：不当成删掉了 .gitignore", async () => {
    const disk = await createDisk(BROKEN);
    const tab = await openTab({ disk });
    disk.gone = true;
    tab.changedSomewhere();
    await vi.waitFor(() => expect(tab.ui()).toMatchObject({ phase: "skipped", reason: "gitignore-unreadable" }));
    expect(h.attaches).toBe(1);
  });
});

describe("只有因为 .gitignore 停下的才因它接上", () => {
  it.each([
    ["没开同步", { enabled: false }, "disabled", true],
    ["没登录", {}, "signed-out", false],
    ["待解锁", { cryptoMode: "user-key" }, "locked", true],
    ["绑了别的服务器", { baseUrl: "http://other.test" }, "other-server", true],
    ["绑了别的账号", { accountRef: "y" }, "other-account", true],
  ])("%s", async (_name, sync, reason, signedIn) => {
    h.signedIn = signedIn;
    const disk = await createDisk(BROKEN);
    const tab = await openTab({ disk, sync });
    expect(tab.ui().reason).toBe(reason);
    const phases = tab.phases.length;
    disk.seed(".gitignore", FIXED);
    tab.changed();
    tab.changedSomewhere();
    await pause(50);
    expect(tab.ui().reason).toBe(reason);
    expect(tab.phases.length).toBe(phases);
    expect(h.attaches).toBe(0);
  });

  it("停着的时候退出了登录：之后改好也不接", async () => {
    const disk = await createDisk(BROKEN);
    const tab = await openTab({ disk });
    h.signedIn = false;
    for (const listener of h.accountChanged) listener();
    await vi.waitFor(() => expect(tab.ui()).toMatchObject({ reason: "signed-out", message: null }));
    disk.seed(".gitignore", FIXED);
    tab.changed();
    await pause(50);
    expect(tab.ui().reason).toBe("signed-out");
    expect(h.attaches).toBe(1);
  });

  it("停着的时候关掉了笔记本：之后的变化不理会", async () => {
    const disk = await createDisk(BROKEN);
    const tab = await openTab({ disk });
    disk.drop(".gitignore");
    tab.changed();
    await tab.app.closeWorkspaceSync();
    await pause(1200);
    expect(tab.ui().phase).toBe("idle");
    expect(h.attaches).toBe(1);
  });
});

describe("开着几个标签页", () => {
  it("一个标签页里改好了：一个接上，另一个知道是在别的标签页同步", async () => {
    h.platform = "web";
    const disk = await createDisk(BROKEN);
    const env = { locks: fakeLocks(), channels: fakeChannels() };
    const one = await openTab({ disk, ...env });
    const two = await openTab({ disk, ...env });
    expect([one.ui().reason, two.ui().reason]).toEqual(["gitignore-invalid", "gitignore-invalid"]);
    await one.backend.writeText(".gitignore", FIXED);
    // 库层把应用自己的写入告诉其他标签页（`data/tabPeers.ts`）。
    one.tabLock.postToTabs({ type: "files", key: one.key, paths: [".gitignore"] });
    await vi.waitFor(() => {
      expect([one.ui().phase, two.ui().phase].filter((phase) => phase === "attached")).toHaveLength(1);
      expect([one.ui().reason, two.ui().reason]).toContain("other-tab");
    });
    expect(await pushed()).toBe(1);
    // 在别的标签页同步时，.gitignore 再变也不自己去接。
    const waiting = one.ui().reason === "other-tab" ? one : two;
    const phases = waiting.phases.length;
    waiting.changed();
    waiting.changedSomewhere();
    await pause(50);
    expect(waiting.phases.length).toBe(phases);
  });
});

describe("已经接上之后才变坏", () => {
  it.each([
    ["解析失败", (disk: Disk) => disk.seed(".gitignore", BROKEN), /\.gitignore 解析失败：第 2 行「\\\\\(」/],
    ["读不出来", (disk: Disk) => void (disk.denied = true), /读取根目录 \.gitignore 失败：没有权限访问/],
  ])("%s：会话还在，状态是出错和原因；改好后接着同步", async (_name, spoil, message) => {
    const disk = await createDisk(FIXED);
    const tab = await openTab({ disk });
    await vi.waitFor(() => expect(tab.ui().status?.phase).toBe("idle"));
    spoil(disk);
    disk.seed("build/new.md", "又一个构建产物");
    await tab.app.manualSync();
    const { status, phase, reason } = tab.ui();
    expect({ phase, reason }).toEqual({ phase: "attached", reason: null });
    expect(status).toMatchObject({ phase: "error", error: expect.stringMatching(message) });
    expect(await pushed()).toBe(1);
    disk.denied = false;
    disk.seed(".gitignore", FIXED);
    await tab.app.manualSync();
    expect(tab.ui().status?.phase).toBe("idle");
    expect(await pushed()).toBe(1);
    expect(h.attaches).toBe(1);
  });
});

type Tab = Awaited<ReturnType<typeof openTab>>;
