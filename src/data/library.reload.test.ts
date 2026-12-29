/**
 * 改完星标等笔记本状态（opennote/main#142）、打完字（#149）就刷新、关掉页面：写盘是异步的，页面没了就做不完。
 *
 * 每个「页面」是独立加载的一份 `library`，有自己的 `window`；磁盘和 `localStorage` 共用。
 * 页面一离开，它还没做完的读写就再也不会落到磁盘上。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRecord } from "./workspaces";
import type { FileSystemBackend } from "../fs/types";
import { MemoryBackend } from "../lib/clip/testing/memoryBackend";

const h = vi.hoisted(() => ({ backend: null as unknown, storage: new Map<string, string>(), capacity: Infinity }));
vi.hoisted(() => {
  vi.stubGlobal("localStorage", {
    get length() {
      return h.storage.size;
    },
    key: (index: number) => [...h.storage.keys()][index] ?? null,
    getItem: (key: string) => h.storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (value.length > h.capacity) throw new DOMException("exceeded the quota", "QuotaExceededError");
      h.storage.set(key, value);
    },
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
const stashed = (kind = "Meta") => [...h.storage.keys()].filter((key) => key.startsWith(`opennote.unsaved${kind}`));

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
  const [lib, { getUi }, { toastStore }] = await Promise.all([import("./library"), import("./ui"), import("../lib/toast")]);
  vi.stubGlobal("window", undefined);
  vi.stubGlobal("document", undefined);
  h.backend = backend;
  await lib.openWorkspace(record);
  const tab = {
    lib,
    getUi,
    starred: () => Object.values(lib.getLibrary().notes).filter((note) => note.starred).map((note) => note.id).sort(),
    text: (id: string) => (lib.getLibrary().notes[id] ?? lib.getLibrary().trash[id])?.content,
    toasts: () => toastStore.get().map((item) => item.message),
    history: async (id: string) => {
      const items = await lib.listSnapshotMeta(id);
      return Promise.all(items.map(async (item) => [item.reason, await lib.readSnapshotContent(item)]));
    },
    /** 准备离开。返回浏览器要不要先问一句。 */
    leave: () => !page.dispatchEvent(new Event("beforeunload", { cancelable: true })),
    /** 离开这一页（刷新、关掉、点到别处），浏览器可能把它原样留着。 */
    hide: () => {
      page.dispatchEvent(new Event("beforeunload", { cancelable: true }));
      page.dispatchEvent(new Event("pagehide"));
      away ??= Promise.withResolvers<void>();
    },
    /** 按「后退」原样回来。 */
    show: () => {
      away?.resolve();
      away = null;
      page.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    },
  };
  open.push(tab);
  return tab;
}

beforeEach(() => {
  h.storage.clear();
  h.capacity = Infinity;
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

describe("没存下的正文", () => {
  it("打完字马上刷新：字还在，并接着存进文件", async () => {
    const first = await openPage();
    first.lib.updateNoteContent("a.md", "a，刚打的字😀");
    first.hide();
    expect(disk.text("a.md")).toBe("a");
    const second = await openPage();
    expect(second.text("a.md")).toBe("a，刚打的字😀");
    await vi.waitFor(() => expect(disk.text("a.md")).toBe("a，刚打的字😀"));
    await vi.waitFor(() => expect(stashed("Note")).toEqual([]));
    expect(second.lib.getLibrary().dirty).toEqual({});
    expect(second.toasts()).toEqual([]);
  });

  it("存好了再刷新：不暂存", async () => {
    const page = await openPage();
    page.lib.updateNoteContent("a.md", "存好的");
    await page.lib.flushAll();
    page.hide();
    expect(stashed("Note")).toEqual([]);
  });

  it("存到一半又打了字：磁盘上是半路那一版，也接得上", async () => {
    const first = await openPage();
    const writeText = disk.writeText.bind(disk);
    const reached = Promise.withResolvers<void>();
    disk.writeText = async (path, text) => {
      await writeText(path, text);
      if (path !== "a.md") return;
      reached.resolve();
      await new Promise(() => undefined);
    };
    first.lib.updateNoteContent("a.md", "a1");
    void first.lib.flushAll();
    await reached.promise;
    first.lib.updateNoteContent("a.md", "a12");
    first.hide();
    disk.writeText = writeText;
    expect(disk.text("a.md")).toBe("a1");
    const second = await openPage();
    expect(second.text("a.md")).toBe("a12");
    await vi.waitFor(() => expect(disk.text("a.md")).toBe("a12"));
    expect((await second.history("a.md")).map(([reason]) => reason)).not.toContain("before-disk");
  });

  it("期间磁盘上那一篇被别处改过：不盖它，没存的字进历史并提示", async () => {
    const first = await openPage();
    first.lib.updateNoteContent("a.md", "a，没存的字");
    first.hide();
    disk.seed("a.md", "a，别处改的");
    const second = await openPage();
    expect(second.text("a.md")).toBe("a，别处改的");
    await vi.waitFor(() => expect(second.toasts()).toEqual(["「a」在别处改过，上次没存的字在历史版本里"]));
    expect(await second.history("a.md")).toEqual([["before-disk", "a，没存的字"]]);
    expect(disk.text("a.md")).toBe("a，别处改的");
    expect(stashed("Note")).toEqual([]);
  });

  it("要进历史却写不进去：暂存的留着，下次再补", async () => {
    const first = await openPage();
    first.lib.updateNoteContent("a.md", "a，没存的字");
    first.hide();
    disk.seed("a.md", "a，别处改的");
    disk.denyWrite.add(".opennote/history");
    const second = await openPage();
    await vi.waitFor(() => expect(second.lib.getLibrary().error).toContain("记录历史版本失败"));
    expect(stashed("Note")).toHaveLength(1);
    disk.denyWrite.clear();
    const third = await openPage();
    await vi.waitFor(async () => expect(await third.history("a.md")).toEqual([["before-disk", "a，没存的字"]]));
  });

  it("期间笔记被改名、移走或删除：在原来的位置写回来并提示，别处那一篇不动", async () => {
    disk.seed("夹/c.md", "c");
    const first = await openPage();
    first.lib.updateNoteContent("夹/c.md", "c，没存的字");
    first.hide();
    await disk.move("夹/c.md", "换了名字.md");
    await disk.remove("夹", { recursive: true });
    const second = await openPage();
    expect(second.text("夹/c.md")).toBe("c，没存的字");
    expect(second.lib.getLibrary().folders["夹"]).toBeDefined();
    expect(second.toasts()).toEqual(["「c」已被移走或删除，上次没存的字写回来了"]);
    await vi.waitFor(() => expect(disk.text("夹/c.md")).toBe("c，没存的字"));
    expect(disk.text("换了名字.md")).toBe("c");
    await vi.waitFor(() => expect(stashed("Note")).toEqual([]));
  });

  it("只改了大小写的改名（磁盘不区分大小写）：接到现在的名字上，不多出一篇", async () => {
    const first = await openPage();
    first.lib.updateNoteContent("a.md", "a，没存的字");
    first.hide();
    await disk.move("a.md", "A.md");
    const [readText, exists] = [disk.readText.bind(disk), disk.exists.bind(disk)];
    disk.readText = (path) => readText(path === "a.md" ? "A.md" : path);
    disk.exists = (path) => exists(path === "a.md" ? "A.md" : path);
    const second = await openPage();
    expect(Object.keys(second.lib.getLibrary().notes).sort()).toEqual(["A.md", "b.md"]);
    await vi.waitFor(() => expect(disk.text("A.md")).toBe("a，没存的字"));
    expect(disk.text("a.md")).toBeNull();
  });

  it("回收站里改的字也一样", async () => {
    disk.seed(".opennote/trash/旧.md", "旧");
    const first = await openPage();
    first.lib.updateNoteContent(".opennote/trash/旧.md", "旧，没存的字");
    first.hide();
    const second = await openPage();
    expect(second.text(".opennote/trash/旧.md")).toBe("旧，没存的字");
    await vi.waitFor(() => expect(disk.text(".opennote/trash/旧.md")).toBe("旧，没存的字"));
  });

  it("新建还没写过盘的：照样留住；名字被占了就让位", async () => {
    const first = await openPage();
    first.lib.createNote({ title: "新的", content: "" });
    first.lib.updateNoteContent("新的.md", "新笔记的字");
    first.hide();
    disk.seed("新的.md", "别人的");
    const second = await openPage();
    await vi.waitFor(() => expect(disk.text("新的 2.md")).toBe("新笔记的字"));
    expect(disk.text("新的.md")).toBe("别人的");
    expect(second.text("新的 2.md")).toBe("新笔记的字");
    expect(second.toasts()).toEqual([]);
  });

  it("几个标签页一起关：改的不是同一篇，都留住；是同一篇，最后关的留在笔记里，另一份进历史", async () => {
    const [one, two] = [await openPage(), await openPage()];
    one.lib.updateNoteContent("a.md", "标签 1 的 a");
    one.lib.updateNoteContent("b.md", "标签 1 的 b");
    two.lib.updateNoteContent("a.md", "标签 2 的 a");
    const now = vi.spyOn(Date, "now");
    now.mockReturnValue(1_800_000_000_000);
    one.hide();
    now.mockReturnValue(1_800_000_000_001);
    two.hide();
    now.mockRestore();
    const next = await openPage();
    expect([next.text("a.md"), next.text("b.md")]).toEqual(["标签 2 的 a", "标签 1 的 b"]);
    await vi.waitFor(() => expect([disk.text("a.md"), disk.text("b.md")]).toEqual(["标签 2 的 a", "标签 1 的 b"]));
    await vi.waitFor(async () => expect(await next.history("a.md")).toEqual([["before-disk", "标签 1 的 a"]]));
    await vi.waitFor(() => expect(stashed("Note")).toEqual([]));
  });

  it("几个标签页各新建了一篇同名的：两篇都在", async () => {
    const [one, two] = [await openPage(), await openPage()];
    for (const [page, text] of [[one, "第一篇"], [two, "第二篇"]] as const) {
      page.lib.createNote({ title: "同名", content: text });
      page.hide();
    }
    await openPage();
    await vi.waitFor(() => expect([disk.text("同名.md"), disk.text("同名 2.md")].sort()).toEqual(["第一篇", "第二篇"]));
  });

  it("浏览器存不下：先问一句再走，报错；存得下的照存；留下来就存进文件", async () => {
    const page = await openPage();
    h.capacity = 1000;
    page.lib.updateNoteContent("a.md", "长".repeat(2000));
    page.lib.updateNoteContent("b.md", "短的");
    expect(page.leave()).toBe(true);
    expect(page.lib.getLibrary().error).toBe("「a」还没存好，浏览器也暂存不下，先别离开：浏览器给这个网站的存储空间满了");
    expect(stashed("Note")).toHaveLength(1);
    await vi.waitFor(() => expect(disk.text("a.md")).toHaveLength(2000));
    await vi.waitFor(() => expect(stashed("Note")).toEqual([]));
    expect(page.leave()).toBe(false);
  });

  it("补写时写不进去：字还在编辑器里，暂存的留着", async () => {
    const first = await openPage();
    first.lib.updateNoteContent("a.md", "没存的字");
    first.hide();
    disk.denyWrite.add("a.md");
    const second = await openPage();
    await vi.waitFor(() => expect(second.lib.getLibrary().error).toContain("写入笔记失败"));
    expect(second.text("a.md")).toBe("没存的字");
    expect(second.lib.getLibrary().dirty).toEqual({ "a.md": true });
    expect(stashed("Note")).toHaveLength(1);
  });

  it("那一篇读不出来：不去写它，暂存的留着并报错", async () => {
    const first = await openPage();
    first.lib.updateNoteContent("a.md", "没存的字");
    first.hide();
    const readText = disk.readText.bind(disk);
    disk.readText = async (path) => {
      if (path === "a.md") throw new Error("EACCES");
      return readText(path);
    };
    const second = await openPage();
    await vi.waitFor(() => expect(second.lib.getLibrary().error).toContain("「a」读不出来，上次没存的字还留着"));
    expect(disk.text("a.md")).toBe("a");
    expect(stashed("Note")).toHaveLength(1);
  });

  it("按「后退」原样回到这一页接着写：暂存的作废，之后存的不会被旧的顶掉", async () => {
    const page = await openPage();
    page.lib.updateNoteContent("a.md", "先打的");
    page.hide();
    page.show();
    expect(stashed("Note")).toEqual([]);
    page.lib.updateNoteContent("a.md", "先打的，又打的");
    await page.lib.flushAll();
    expect(disk.text("a.md")).toBe("先打的，又打的");
    const next = await openPage();
    expect(next.text("a.md")).toBe("先打的，又打的");
    expect((await next.history("a.md")).map(([reason]) => reason)).not.toContain("before-disk");
  });
});
