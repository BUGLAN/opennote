/**
 * 没开同步的浏览器笔记本开着两个标签页（opennote/main#121）：只有库层，没有同步层。
 *
 * 每个「标签页」是独立加载的一份 `library`；两边共用磁盘、Web Locks 和 BroadcastChannel（后两样是假的）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRecord } from "./workspaces";
import { MemoryBackend } from "../lib/clip/testing/memoryBackend";
import { fakeChannels, fakeLocks } from "../sync/tabLockTestHarness";

const h = vi.hoisted(() => ({ disk: null as unknown }));
vi.hoisted(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  });
});
vi.mock("./workspaces", async (original) => ({
  ...(await original<object>()),
  activeWorkspaceRecord: () => null,
  resolveBackend: async () => h.disk,
  setActiveWorkspace: () => undefined,
}));

const NOTE = "a.md";
let disk: MemoryBackend;
let locks: ReturnType<typeof fakeLocks>;
let channels: ReturnType<typeof fakeChannels>;
let sent: unknown[];
let record: WorkspaceRecord;
let counter = 0;
let open: { close(): Promise<void> }[] = [];

async function openTab(options: { locks?: null } = {}) {
  vi.resetModules();
  const [lib, tabLock, { getUi, patchUi }, { toastStore }] = await Promise.all([
    import("./library"), import("../sync/tabLock"), import("./ui"), import("../lib/toast"),
  ]);
  const createChannel = (name: string) => {
    const channel = channels(name);
    const post = channel.postMessage.bind(channel);
    channel.postMessage = (message) => {
      sent.push(message);
      post(message);
    };
    return channel;
  };
  tabLock.setTabLockEnvForTests({ locks: options.locks === null ? null : locks, createChannel });
  // 落盘只由用例显式触发，不和自动保存的定时器抢时序。
  patchUi({ autoSave: "onFocusChange" });
  await lib.openWorkspace(record);
  const tab = {
    lib,
    text: (path = NOTE) => lib.getLibrary().notes[path]?.content,
    notes: () => Object.keys(lib.getLibrary().notes).sort(),
    folders: () => Object.keys(lib.getLibrary().folders).sort(),
    trash: () => Object.keys(lib.getLibrary().trash).sort(),
    dirty: () => Object.keys(lib.getLibrary().dirty),
    type: (text: string, path = NOTE) => lib.updateNoteContent(path, text),
    expanded: () => getUi().expanded,
    starred: () => Object.values(lib.getLibrary().notes).filter((note) => note.starred).map((note) => note.id).sort(),
    history: async (path = NOTE) => {
      const items = await lib.listSnapshotMeta(path);
      return Promise.all(items.map(async (item) => [item.reason, await lib.readSnapshotContent(item)]));
    },
    toasts: () => toastStore.get().map((item) => item.message),
    close: () => lib.closeWorkspace(),
  };
  open.push(tab);
  return tab;
}
type Tab = Awaited<ReturnType<typeof openTab>>;

/** 等消息和刷新都走完；用来断言「什么都没再发生」。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

let one: Tab;
let two: Tab;

function useKind(kind: "opfs" | "fsa"): void {
  beforeEach(async () => {
    counter += 1;
    record = { id: "w", name: "w", kind, location: `t${counter}`, addedAt: 1, lastOpenedAt: 1 };
    disk = new MemoryBackend();
    h.disk = disk;
    disk.seed(NOTE, "第一段");
    disk.seed("旧/b.md", "b");
    locks = fakeLocks();
    channels = fakeChannels();
    sent = [];
    one = await openTab();
    two = await openTab();
    await settle();
  });
}
afterEach(async () => {
  for (const tab of [...open].reverse()) await tab.close();
  open = [];
});

describe.each(["opfs", "fsa"] as const)("没开同步，两个标签页互相刷新（%s）", (kind) => {
  useKind(kind);

  it("任一标签页保存的内容，另一个也更新，不会来回广播", async () => {
    one.type("标签 1 写的");
    await one.lib.flushAll();
    await vi.waitFor(() => expect(two.text()).toBe("标签 1 写的"));
    two.type("标签 2 接着写");
    await two.lib.flushAll();
    await vi.waitFor(() => expect(one.text()).toBe("标签 2 接着写"));
    await settle();
    expect(sent.filter((message) => JSON.stringify(message).includes(NOTE))).toHaveLength(2);
    expect([one.dirty(), two.dirty()]).toEqual([[], []]);
  });

  it("新建、改名、删除笔记", async () => {
    const note = one.lib.createNote({ title: "新的一篇", content: "正文" });
    await one.lib.flushAll();
    await vi.waitFor(() => expect(two.text(note.id)).toBe("正文"));
    await one.lib.renameNote(note.id, "换了名字");
    await vi.waitFor(() => expect(two.notes()).toEqual(["a.md", "换了名字.md", "旧/b.md"].sort()));
    await one.lib.trashNote("换了名字.md");
    await vi.waitFor(() => expect(two.trash()).toEqual([".opennote/trash/换了名字.md"]));
    expect(two.notes()).toEqual(["a.md", "旧/b.md"]);
    await two.lib.restoreNote(".opennote/trash/换了名字.md");
    await vi.waitFor(() => expect(one.text("换了名字.md")).toBe("正文"));
    expect(one.trash()).toEqual([]);
    await one.lib.trashNote(NOTE);
    await vi.waitFor(() => expect(two.trash()).toHaveLength(1));
    await one.lib.emptyTrash();
    await vi.waitFor(() => expect(two.trash()).toEqual([]));
  });

  it("新建、改名、删除文件夹；附件目录不会变成文件夹", async () => {
    one.lib.createFolder("空的");
    await vi.waitFor(() => expect(two.folders()).toEqual(["旧", "空的"].sort()));
    await one.lib.renameFolder("旧", "新");
    await vi.waitFor(() => expect(two.text("新/b.md")).toBe("b"));
    expect(two.folders()).toEqual(["新", "空的"].sort());
    await one.lib.deleteFolder("新", "trash");
    await vi.waitFor(() => expect(two.folders()).toEqual(["空的"]));
    expect(two.notes()).toEqual([NOTE]);
    expect(two.trash()).toEqual([".opennote/trash/新/b.md"]);
  });

  it("切走笔记本之前的最后一次保存也通知到；切走之后不再收发", async () => {
    one.type("关之前写的");
    await one.lib.closeWorkspace();
    await vi.waitFor(() => expect(two.text()).toBe("关之前写的"));
    const before = sent.length;
    two.type("只剩标签 2");
    await two.lib.flushAll();
    await settle();
    expect(one.text()).toBeUndefined();
    expect(sent.length).toBe(before + 1);
  });

  it("正在打开时别的标签页保存了：打开完补上", async () => {
    let saved = false;
    // 第三个标签页读完正文、还没打开完的时候，标签 1 保存。
    const readText = disk.readText.bind(disk);
    disk.readText = async (path) => {
      const text = await readText(path);
      if (path === NOTE && !saved) {
        saved = true;
        one.type("打开途中写的");
        await one.lib.flushAll();
      }
      return text;
    };
    const three = await openTab();
    disk.readText = readText;
    expect(saved).toBe(true);
    await vi.waitFor(() => expect(three.text()).toBe("打开途中写的"));
  });
});

describe.each(["opfs", "fsa"] as const)("标签 2 有没落盘的字，标签 1 保存了同一篇（%s）", (kind) => {
  useKind(kind);

  it("字留在编辑器里并写进磁盘，标签 1 那一版进历史，有提示，两边最后一致", async () => {
    two.type("第一段\n标签 2 正在打的话");
    one.type("第一段\n标签 1 写的");
    await one.lib.flushAll();
    await vi.waitFor(() => expect(one.text()).toBe("第一段\n标签 2 正在打的话"));
    expect(two.text()).toBe("第一段\n标签 2 正在打的话");
    expect(disk.text(NOTE)).toBe("第一段\n标签 2 正在打的话");
    expect(two.dirty()).toEqual([]);
    expect(await two.history()).toContainEqual(["conflict", "第一段\n标签 1 写的"]);
    expect(two.toasts()).toEqual([expect.stringContaining("「a」")]);
    expect(one.toasts()).toEqual([]);
  });

  it("标签 1 把它删了：字还在，笔记写回原来的名字", async () => {
    two.type("第一段\n标签 2 正在打的话");
    await one.lib.trashNote(NOTE);
    await vi.waitFor(() => expect(two.toasts()).toHaveLength(1));
    expect(two.text()).toBe("第一段\n标签 2 正在打的话");
    expect(two.dirty()).toEqual([NOTE]);
    await two.lib.flushAll();
    await vi.waitFor(() => expect(one.text()).toBe("第一段\n标签 2 正在打的话"));
    expect(disk.text(NOTE)).toBe("第一段\n标签 2 正在打的话");
  });

  it("别的标签页那一版存不进历史 ⇒ 不去盖它，字也还在", async () => {
    const writeText = disk.writeText.bind(disk);
    two.type("标签 2 正在打的话");
    disk.writeText = async (path, text) => {
      if (path.startsWith(".opennote/history/")) throw new Error("空间满了");
      await writeText(path, text);
    };
    one.type("标签 1 写的");
    await one.lib.flushAll();
    await settle();
    expect(disk.text(NOTE)).toBe("标签 1 写的");
    expect(two.text()).toBe("标签 2 正在打的话");
    expect(two.dirty()).toEqual([NOTE]);
    expect(two.lib.getLibrary().error).toContain("没能存进历史");
    disk.writeText = writeText;
    await two.lib.flushAll();
    expect(disk.text(NOTE)).toBe("标签 2 正在打的话");
  });
});

describe("两个标签页恰好同时写同一篇", () => {
  useKind("opfs");

  /** 标签 1 核对完、正要写的那一刻，标签 2 也来保存。 */
  async function saveTogether(): Promise<void> {
    const writeText = disk.writeText.bind(disk);
    let second: Promise<void> | null = null;
    disk.writeText = async (path, text) => {
      if (path === NOTE && second === null) {
        second = two.lib.flushAll();
        await settle();
      }
      await writeText(path, text);
    };
    one.type("标签 1 写的");
    two.type("标签 2 写的");
    await one.lib.flushAll();
    await second;
    await settle();
  }

  it("核对和写入是一步：先写的那一版进历史，没有被静默盖掉", async () => {
    await saveTogether();
    expect(disk.text(NOTE)).toBe("标签 2 写的");
    expect([one.text(), two.text()]).toEqual(["标签 2 写的", "标签 2 写的"]);
    expect(await two.history()).toContainEqual(["conflict", "标签 1 写的"]);
    expect(locks.holders(`opennote:sync:opfs:${record.location}:file:${NOTE}`)).toBe(0);
  });

  it("没有 Web Locks 的环境照常保存", async () => {
    const three = await openTab({ locks: null });
    three.type("标签 3 写的");
    await three.lib.flushAll();
    await vi.waitFor(() => expect(one.text()).toBe("标签 3 写的"));
  });
});

/** 笔记本状态文件（星标、展开的文件夹、上次打开的笔记、画布视口）。 */
const STATE = ".opennote/state.json";
const state = () => JSON.parse(disk.text(STATE) ?? "{}") as Record<string, unknown>;

describe.each(["opfs", "fsa"] as const)("星标等笔记本状态不被另一个标签页的旧内容盖掉（%s）", (kind) => {
  useKind(kind);

  it("标签 1 加、去星标，标签 2 跟着变；标签 2 切到后台不会盖掉", async () => {
    one.lib.setStarred(NOTE, true);
    await one.lib.flushMeta();
    await vi.waitFor(() => expect(two.starred()).toEqual([NOTE]));
    await two.lib.flushForClose();
    expect(state().starred).toEqual([NOTE]);

    one.lib.setStarred(NOTE, false);
    await one.lib.flushMeta();
    await vi.waitFor(() => expect(two.starred()).toEqual([]));
    await two.lib.flushForClose();
    expect(state().starred).toEqual([]);
  });

  it("没改过的标签页切到后台：不写盘，也不通知别人", async () => {
    one.lib.setStarred(NOTE, true);
    await one.lib.flushMeta();
    await settle();
    const before = sent.length;
    await two.lib.flushForClose();
    await one.lib.flushForClose();
    await settle();
    expect(sent.length).toBe(before);
  });

  it("两边各加一个星标，同时落盘：都留下，两边界面一致", async () => {
    one.lib.setStarred(NOTE, true);
    two.lib.setStarred("旧/b.md", true);
    await Promise.all([one.lib.flushMeta(), two.lib.flushMeta()]);
    expect((state().starred as string[]).sort()).toEqual([NOTE, "旧/b.md"].sort());
    await vi.waitFor(() => expect([one.starred(), two.starred()]).toEqual([[NOTE, "旧/b.md"].sort(), [NOTE, "旧/b.md"].sort()]));
  });

  it("刚加的星标还没落盘时整库重扫：星标还在", async () => {
    one.lib.setStarred(NOTE, true);
    await one.lib.rescanWorkspace();
    expect(one.starred()).toEqual([NOTE]);
    await one.lib.flushMeta();
    expect(state().starred).toEqual([NOTE]);
  });

  it("标签 1 改名、移进回收站再由标签 2 恢复：星标跟着笔记", async () => {
    one.lib.setStarred(NOTE, true);
    await one.lib.renameNote(NOTE, "换了名字");
    await one.lib.flushMeta();
    await vi.waitFor(() => expect(two.starred()).toEqual(["换了名字.md"]));
    await two.lib.flushForClose();
    expect(state().starred).toEqual(["换了名字.md"]);
    await one.lib.trashNote("换了名字.md");
    await vi.waitFor(() => expect(two.trash()).toHaveLength(1));
    await two.lib.restoreNote(".opennote/trash/换了名字.md");
    expect(two.starred()).toEqual(["换了名字.md"]);
    await vi.waitFor(() => expect(one.starred()).toEqual(["换了名字.md"]));
  });

  it("画布视口、展开的文件夹、上次打开的笔记各记各的改动；文件树不跟着另一个标签页展开", async () => {
    one.lib.setCanvasViewport("图.canvas", { x: 1, y: 2, zoom: 1 });
    one.lib.expandFolder("旧");
    one.lib.openNote("旧/b.md");
    await one.lib.flushMeta();
    two.lib.setCanvasViewport("另一张.canvas", { x: 3, y: 4, zoom: 2 });
    two.lib.expandFolder("新");
    await two.lib.flushMeta();
    expect(state()).toMatchObject({
      expanded: ["旧", "新"],
      lastOpened: "旧/b.md",
      canvasViewport: { "图.canvas": { x: 1, y: 2, zoom: 1 }, "另一张.canvas": { x: 3, y: 4, zoom: 2 } },
    });
    expect(two.lib.getCanvasViewport("图.canvas")).toEqual({ x: 1, y: 2, zoom: 1 });
    expect(two.expanded()).toEqual(["新"]);
    one.lib.collapseFolder("旧");
    await one.lib.flushMeta();
    expect(state().expanded).toEqual(["新"]);
  });

  it("状态文件读不出来：不拿这个标签页的内容去盖，报错，能读了再补上", async () => {
    one.lib.setStarred(NOTE, true);
    await one.lib.flushMeta();
    await vi.waitFor(() => expect(two.starred()).toEqual([NOTE]));
    const before = disk.text(STATE);
    const readText = disk.readText.bind(disk);
    disk.readText = async (path) => {
      if (path === STATE) throw new Error("读不出来");
      return readText(path);
    };
    two.lib.setStarred("旧/b.md", true);
    await two.lib.flushMeta();
    expect(disk.text(STATE)).toBe(before);
    expect(two.lib.getLibrary().error).toContain("写入笔记本元数据失败");
    disk.readText = readText;
    await two.lib.flushMeta();
    expect(state().starred).toEqual([NOTE, "旧/b.md"]);
  });

  it("状态文件坏了：只备份一次，重扫和落盘都不丢这个标签页里的星标", async () => {
    one.lib.setStarred(NOTE, true);
    await one.lib.flushMeta();
    await two.lib.closeWorkspace();
    disk.seed(STATE, "{ 坏了");
    await one.lib.rescanWorkspace();
    expect(one.starred()).toEqual([NOTE]);
    expect(one.lib.getLibrary().error).toContain("笔记本状态文件损坏");
    await one.lib.flushMeta();
    expect(state().starred).toEqual([NOTE]);
    const backups = (await disk.list(".opennote")).filter((entry) => entry.name.startsWith("state.json.corrupt-"));
    expect(backups).toHaveLength(1);
  });
});
