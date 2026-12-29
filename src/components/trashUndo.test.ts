/**
 * 侧栏里单独一篇笔记：右键 →「移到回收站」→ 点提示里的「撤销」。
 *
 * 没有 DOM，用静态渲染走一遍真实的侧栏；渲染时把每一行的右键处理函数留下来，测试直接调它。
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryBackend } from "../lib/clip/testing/memoryBackend";
import type { WorkspaceRecord } from "../data/workspaces";

interface RowProps {
  role?: string;
  onContextMenu?: (event: { preventDefault(): void; clientX: number; clientY: number }) => void;
}
const h = vi.hoisted(() => ({ disk: null as unknown, rows: [] as unknown[], menu: [] as unknown[] }));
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
  const runtime = await original<{ jsxDEV: (type: unknown, props: RowProps, ...rest: unknown[]) => unknown }>();
  return {
    ...runtime,
    jsxDEV: (type: unknown, props: RowProps, ...rest: unknown[]) => {
      if (props.role === "treeitem") h.rows.push(props);
      return runtime.jsxDEV(type, props, ...rest);
    },
  };
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { closeWorkspace, getLibrary, openWorkspace } from "../data/library";
import { getUi } from "../data/ui";
import { toastStore, type ToastItem } from "../lib/toast";
import type { MenuItem } from "./Overlays";
import { Sidebar, type SidebarProps } from "./Sidebar";

const record: WorkspaceRecord = { id: "test", name: "临时笔记本", kind: "node", location: "unused", addedAt: 1, lastOpenedAt: 1 };
let disk: MemoryBackend;

/** 树里只有一篇笔记：右键它，点「移到回收站」。 */
function clickTrash(): void {
  const props = {
    library: getLibrary(),
    ui: { ...getUi(), sidebarOpen: true },
    scope: { kind: "all" },
    tab: "files",
    activeId: null,
    workspace: record,
    workspaces: [record],
    updateView: { visible: false },
    entries: {},
    inboxPending: 0,
  } as unknown as SidebarProps;
  h.rows = [];
  renderToStaticMarkup(createElement(Sidebar, props));
  const [row] = h.rows as RowProps[];
  // 只有打开菜单这一下要问是不是触屏。
  Object.assign(globalThis, { window: { matchMedia: () => ({ matches: false }) } });
  try {
    row.onContextMenu!({ preventDefault: () => undefined, clientX: 0, clientY: 0 });
  } finally {
    Reflect.deleteProperty(globalThis, "window");
  }
  void (h.menu as MenuItem[]).find((item) => item.id === "trash")!.run();
}

async function trashFromMenu(): Promise<ToastItem> {
  clickTrash();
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
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(disk, "move").mockRejectedValue(new Error("磁盘满了"));
  clickTrash();
  await vi.waitFor(() => expect(getLibrary().error ?? "").toContain("磁盘满了"));
  expect(toastStore.get()).toEqual([]);
  expect(Object.keys(getLibrary().notes)).toEqual(["甲.md"]);
});
