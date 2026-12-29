/**
 * 侧栏里移到回收站、撤销、恢复、删除文件夹、清空回收站：做成了才说做成了。
 *
 * 没有 DOM，用静态渲染走一遍真实的侧栏；渲染时把每一行、每个按钮的处理函数留下来，测试直接调。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryBackend } from "../lib/clip/testing/memoryBackend";
import type { WorkspaceRecord } from "../data/workspaces";

interface NodeProps {
  role?: string;
  title?: string;
  children?: unknown;
  onClick?: (event: { stopPropagation(): void }) => unknown;
  onContextMenu?: (event: { preventDefault(): void; clientX: number; clientY: number }) => void;
}
const h = vi.hoisted(() => ({ disk: null as unknown, nodes: [] as unknown[], menu: [] as unknown[] }));
vi.hoisted(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  });
});
vi.mock("../data/workspaces", async (original) => ({
  ...(await original<object>()),
  activeWorkspaceRecord: () => null,
  resolveBackend: async () => h.disk,
  setActiveWorkspace: () => undefined,
}));
vi.mock("./Overlays", async (original) => ({
  ...(await original<object>()),
  openMenu: (_x: number, _y: number, items: unknown[]) => void (h.menu = items),
}));
vi.mock("react/jsx-dev-runtime", async (original) => {
  const runtime = await original<{ jsxDEV: (type: unknown, props: NodeProps, ...rest: unknown[]) => unknown }>();
  return {
    ...runtime,
    jsxDEV: (type: unknown, props: NodeProps, ...rest: unknown[]) => {
      if (props.role === "treeitem" || type === "button") h.nodes.push(props);
      return runtime.jsxDEV(type, props, ...rest);
    },
  };
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { closeWorkspace, createNote, flushAll, getLibrary, openWorkspace, renameNote, trashNote } from "../data/library";
import { getUi } from "../data/ui";
import { closeDialog, dialogStore, type ConfirmRequest } from "../lib/dialogs";
import { toastStore, type ToastItem } from "../lib/toast";
import type { MenuItem } from "./Overlays";
import { Sidebar, type SidebarProps } from "./Sidebar";
import { announceCreated, trashOne } from "./treeBatchMenu";

const record: WorkspaceRecord = { id: "test", name: "临时笔记本", kind: "node", location: "unused", addedAt: 1, lastOpenedAt: 1 };
let disk: MemoryBackend;

function render(tab: "files" | "trash"): NodeProps[] {
  const props = {
    library: getLibrary(),
    ui: { ...getUi(), sidebarOpen: true },
    scope: { kind: "all" },
    tab,
    activeId: null,
    workspace: record,
    workspaces: [record],
    updateView: { visible: false },
    entries: {},
    inboxPending: 0,
  } as unknown as SidebarProps;
  h.nodes = [];
  renderToStaticMarkup(createElement(Sidebar, props));
  return h.nodes as NodeProps[];
}

/** 右键树里的第一行，选一项。 */
function pickFromMenu(id: string): void {
  const row = render("files").find((node) => node.role === "treeitem")!;
  // 只有打开菜单这一下要问是不是触屏。
  Object.assign(globalThis, { window: { matchMedia: () => ({ matches: false }) } });
  try {
    row.onContextMenu!({ preventDefault: () => undefined, clientX: 0, clientY: 0 });
  } finally {
    Reflect.deleteProperty(globalThis, "window");
  }
  void (h.menu as MenuItem[]).find((item) => item.id === id)!.run();
}

/** 点回收站里的一个按钮。 */
async function clickInTrash(name: string): Promise<void> {
  const button = render("trash").find((node) => node.title === name || node.children === name)!;
  await button.onClick!({ stopPropagation: () => undefined });
}

/** 从现在起什么都写不进去、删不掉。 */
function breakDisk(): void {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  for (const method of ["move", "remove"] as const) vi.spyOn(disk, method).mockRejectedValue(new Error("磁盘满了"));
}

/** 点对话框的一个按钮；`null` = 按 Esc 关掉。 */
async function answer(value: boolean | null): Promise<void> {
  await vi.waitFor(() => expect(dialogStore.get()).not.toBeNull());
  if (value === null) return closeDialog();
  (dialogStore.get() as ConfirmRequest).resolve(value);
  dialogStore.set(null);
}

const messages = () => toastStore.get().map((toast) => toast.message);

async function trashFromMenu(): Promise<ToastItem> {
  pickFromMenu("trash");
  await vi.waitFor(() => expect(toastStore.get()).toHaveLength(1));
  return toastStore.get()[0];
}

beforeEach(async () => {
  disk = new MemoryBackend();
  h.disk = disk;
  disk.seed("甲.md", "# 甲\n");
  await openWorkspace(record, { silent: true });
});
afterEach(async () => {
  toastStore.set([]);
  dialogStore.set(null);
  await closeWorkspace();
  vi.restoreAllMocks();
});

it("点「撤销」，笔记回到原处", async () => {
  const toast = await trashFromMenu();
  expect(toast).toMatchObject({ message: "「甲」已移入回收站", kind: "info", action: { label: "撤销" } });
  await vi.waitFor(() => expect(Object.keys(getLibrary().trash)).toEqual([".opennote/trash/甲.md"]));
  expect(getLibrary().notes).toEqual({});

  toast.action!.run();
  await vi.waitFor(() => expect(Object.keys(getLibrary().notes)).toEqual(["甲.md"]));
  expect(getLibrary().trash).toEqual({});
  expect(disk.text("甲.md")).toBe("# 甲\n");
});

it("回收站里已经有同名的：撤回的是刚移走的这一篇", async () => {
  await closeWorkspace();
  disk.seed(".opennote/trash/甲.md", "# 更早删掉的\n");
  await openWorkspace(record, { silent: true });

  const toast = await trashFromMenu();
  await vi.waitFor(() => expect(Object.keys(getLibrary().trash)).toHaveLength(2));
  toast.action!.run();
  await vi.waitFor(() => expect(Object.keys(getLibrary().notes)).toEqual(["甲.md"]));
  expect(disk.text("甲.md")).toBe("# 甲\n");
  expect(Object.keys(getLibrary().trash)).toEqual([".opennote/trash/甲.md"]);
});

it("没撤回来：说出来，不是没有反应", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const toast = await trashFromMenu();
  await vi.waitFor(() => expect(Object.keys(getLibrary().trash)).toHaveLength(1));
  vi.spyOn(disk, "move").mockRejectedValue(new Error("磁盘满了"));
  toast.action!.run();
  await vi.waitFor(() => expect(toastStore.get().at(-1)).toMatchObject({ kind: "danger", message: "「甲」没能撤销" }));
  expect(getLibrary().error).toContain("磁盘满了");
});

it("没移走：不说已移入回收站", async () => {
  breakDisk();
  pickFromMenu("trash");
  await vi.waitFor(() => expect(getLibrary().error ?? "").toContain("磁盘满了"));
  expect(toastStore.get()).toEqual([]);
  expect(Object.keys(getLibrary().notes)).toEqual(["甲.md"]);
});

it("已经在回收站里的那篇：说明白，不假装又移了一次", async () => {
  await trashNote("甲.md");
  await trashOne(getLibrary().trash[".opennote/trash/甲.md"]);
  expect(messages()).toEqual(["「甲」已经在回收站里"]);
});

it("刚新建的笔记马上改了名：提示里的「移到回收站」移的还是它", async () => {
  const note = createNote({ content: "" });
  announceCreated(note, "已新建笔记");
  await flushAll();
  await renameNote(note.id, "新名字");
  toastStore.get()[0].action!.run();
  await vi.waitFor(() => expect(Object.keys(getLibrary().trash)).toEqual([".opennote/trash/新名字.md"]));
});

it("恢复：做成了才说「已恢复」", async () => {
  await trashNote("甲.md");
  breakDisk();
  await clickInTrash("恢复");
  expect(getLibrary().error).toContain("恢复失败");
  expect(messages()).toEqual([]);

  vi.restoreAllMocks();
  await clickInTrash("恢复");
  expect(messages()).toEqual(["已恢复"]);
  expect(Object.keys(getLibrary().notes)).toEqual(["甲.md"]);
});

it("清空回收站没清成：不说「没有可清除的笔记」", async () => {
  await trashNote("甲.md");
  breakDisk();
  const clicked = clickInTrash("清空");
  await answer(true);
  await clicked;
  expect(getLibrary().error).toContain("清空回收站失败");
  expect(messages()).toEqual([]);
});

describe("删除文件夹", () => {
  beforeEach(async () => {
    await closeWorkspace();
    disk.seed("项目/乙.md", "# 乙\n");
    await openWorkspace(record, { silent: true });
  });

  it.each([true, false])("没删成就不说删掉了（连同笔记：%s）", async (withNotes) => {
    breakDisk();
    pickFromMenu("delete");
    await answer(withNotes);
    await vi.waitFor(() => expect(getLibrary().error ?? "").toContain("删除文件夹失败"));
    expect(messages()).toEqual([]);
    expect(disk.text("项目/乙.md")).toBe("# 乙\n");
  });

  it.each([
    [true, "文件夹与笔记已移入回收站", ".opennote/trash/项目/乙.md"],
    [false, "文件夹已删除，笔记已上移", "乙.md"],
  ])("删成了照旧提示（连同笔记：%s）", async (withNotes, message, path) => {
    pickFromMenu("delete");
    await answer(withNotes);
    await vi.waitFor(() => expect(messages()).toEqual([message]));
    expect(disk.text(path)).toBe("# 乙\n");
  });

  it("按 Esc 关掉对话框：什么都不动", async () => {
    pickFromMenu("delete");
    await answer(null);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(messages()).toEqual([]);
    expect(disk.text("项目/乙.md")).toBe("# 乙\n");
    expect(getLibrary().folders["项目"]).toBeDefined();
  });
});
