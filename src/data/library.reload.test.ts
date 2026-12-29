/**
 * 改完星标等笔记本状态就刷新、关掉页面（opennote/main#142）：写盘是异步的，页面没了就做不完。
 *
 * 每个「页面」是独立加载的一份 `library`，有自己的 `window`；磁盘和 `localStorage` 共用。
 * 页面一离开，它还没做完的读写就再也不会落到磁盘上。
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceRecord } from "./workspaces";
import type { FileSystemBackend } from "../fs/types";
import { MemoryBackend } from "../lib/clip/testing/memoryBackend";

const h = vi.hoisted(() => ({ backend: null as unknown, storage: new Map<string, string>() }));
vi.hoisted(() => {
  vi.stubGlobal("localStorage", {
    get length() {
      return h.storage.size;
    },
    key: (index: number) => [...h.storage.keys()][index] ?? null,
    getItem: (key: string) => h.storage.get(key) ?? null,
    setItem: (key: string, value: string) => void h.storage.set(key, value),
    removeItem: (key: string) => void h.storage.delete(key),
  });
});
vi.mock("./workspaces", async (original) => ({
  ...(await original<object>()),
  activeWorkspaceRecord: () => null,
  resolveBackend: async () => h.backend,
  setActiveWorkspace: () => undefined,
}));

const STATE = ".opennote/state.json";
const record: WorkspaceRecord = { id: "w", name: "w", kind: "node", location: "w", addedAt: 1, lastOpenedAt: 1 };
let disk: MemoryBackend;
let open: { hide(): void }[] = [];

const starredOnDisk = () => (JSON.parse(disk.text(STATE) ?? "{}") as { starred?: string[] }).starred ?? [];
const stashed = () => [...h.storage.keys()].filter((key) => key.startsWith("opennote.unsavedMeta"));

async function openPage() {
  /** 离开期间发起的读写都停在这里，回来了才接着做。 */
  let away: { promise: Promise<void>; resolve(): void } | null = null;
  const backend = new Proxy(disk, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (typeof value !== "function") return value;
      const call = (...args: unknown[]) => (value as (...args: unknown[]) => unknown).apply(target, args);
      return (...args: unknown[]) => (away ? away.promise.then(() => call(...args)) : call(...args));
    },
  }) as unknown as FileSystemBackend;
  const page = new EventTarget();
  vi.resetModules();
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", new EventTarget());
  const [lib, { getUi }] = await Promise.all([import("./library"), import("./ui")]);
  vi.stubGlobal("window", undefined);
  vi.stubGlobal("document", undefined);
  h.backend = backend;
  await lib.openWorkspace(record);
  const tab = {
    lib,
    getUi,
    starred: () => Object.values(lib.getLibrary().notes).filter((note) => note.starred).map((note) => note.id).sort(),
    /** 离开这一页（刷新、关掉、点到别处），浏览器可能把它原样留着。 */
    hide: () => {
      page.dispatchEvent(new Event("beforeunload"));
      page.dispatchEvent(new Event("pagehide"));
      away ??= Promise.withResolvers<void>();
    },
    /** 按「后退」原样回来。 */
    show: () => {
      away?.resolve();
      away = null;
      page.dispatchEvent(new Event("pageshow"));
    },
  };
  open.push(tab);
  return tab;
}

beforeEach(() => {
  h.storage.clear();
  disk = new MemoryBackend();
  disk.seed("a.md", "a");
  disk.seed("b.md", "b");
});
// 上一条用例的页面都关掉，免得它们的定时器动到下一条的暂存。
afterEach(() => {
  for (const tab of open) tab.hide();
  open = [];
});

it("加、去星标后马上刷新：都留着，并补写进状态文件", async () => {
  const first = await openPage();
  first.lib.setStarred("a.md", true);
  first.hide();
  expect(starredOnDisk()).toEqual([]);

  const second = await openPage();
  expect(second.starred()).toEqual(["a.md"]);
  await vi.waitFor(() => expect(starredOnDisk()).toEqual(["a.md"]));
  await vi.waitFor(() => expect(stashed()).toEqual([]));

  second.lib.setStarred("a.md", false);
  second.hide();
  const third = await openPage();
  expect(third.starred()).toEqual([]);
  await vi.waitFor(() => expect(starredOnDisk()).toEqual([]));
});

it("还没补写就又刷新：两次的改动都留着", async () => {
  const first = await openPage();
  first.lib.setStarred("a.md", true);
  first.hide();
  const second = await openPage();
  second.lib.setStarred("b.md", true);
  second.hide();
  const third = await openPage();
  expect(third.starred()).toEqual(["a.md", "b.md"]);
  await vi.waitFor(() => expect(starredOnDisk().sort()).toEqual(["a.md", "b.md"]));
});

it("展开的文件夹、上次打开的笔记、画布视口也一样", async () => {
  disk.seed("夹/c.md", "c");
  const first = await openPage();
  first.lib.expandFolder("夹");
  first.lib.openNote("b.md");
  first.lib.setCanvasViewport("图.canvas", { x: 1, y: 2, zoom: 1 });
  first.hide();
  const second = await openPage();
  expect(second.getUi()).toMatchObject({ expanded: ["夹"], activeId: "b.md" });
  expect(second.lib.getCanvasViewport("图.canvas")).toEqual({ x: 1, y: 2, zoom: 1 });
});

it("没有没落盘的改动：离开时不暂存", async () => {
  const page = await openPage();
  page.lib.setStarred("a.md", true);
  await page.lib.flushMeta();
  page.hide();
  expect(stashed()).toEqual([]);
});

it("一个标签页带着没落盘的改动关掉，另一个开着的下次落盘时一并写上", async () => {
  const closing = await openPage();
  const staying = await openPage();
  closing.lib.setStarred("a.md", true);
  closing.hide();
  staying.lib.setStarred("b.md", true);
  await staying.lib.flushMeta();
  expect(starredOnDisk().sort()).toEqual(["a.md", "b.md"]);
  expect(staying.starred()).toEqual(["a.md", "b.md"]);
  expect(stashed()).toEqual([]);
});

it("状态文件写不进去：暂存的留着，能写了再补上", async () => {
  const first = await openPage();
  first.lib.setStarred("a.md", true);
  first.hide();
  disk.denyWrite.add(STATE);
  const second = await openPage();
  await vi.waitFor(() => expect(second.lib.getLibrary().error).toContain("写入笔记本元数据失败"));
  expect(second.starred()).toEqual(["a.md"]);
  expect(stashed()).toHaveLength(1);
  disk.denyWrite.clear();
  await second.lib.flushMeta();
  expect(starredOnDisk()).toEqual(["a.md"]);
  expect(stashed()).toEqual([]);
});

it("按「后退」原样回到这一页：之后去掉的星标不会被离开时暂存的那份加回来", async () => {
  const page = await openPage();
  page.lib.setStarred("a.md", true);
  page.hide();
  expect(stashed()).toHaveLength(1);
  page.show();
  page.lib.setStarred("a.md", false);
  await page.lib.flushMeta();
  expect(starredOnDisk()).toEqual([]);
  expect(page.starred()).toEqual([]);
  expect(stashed()).toEqual([]);
});
