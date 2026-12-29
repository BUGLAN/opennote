import { readdirSync, readFileSync } from "node:fs";
import { createElement, type KeyboardEvent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getLibrary } from "../data/library";
import { getUi } from "../data/ui";
import type { WorkspaceRecord } from "../data/workspaces";
import { updateViewFor } from "../lib/updateView";
import { enterMenu, leaveMenu, menuKeyTarget, onMenuKeyDown, watchOutsidePress } from "./menuKeys";
import { closeMenu, MenuHost, openMenu, type MenuItem } from "./Overlays";
import { Sidebar, type SidebarProps } from "./Sidebar";

const items: MenuItem[] = [
  { id: "open", label: "打开", icon: "note", run: () => {} },
  { id: "copy-path", label: "复制地址", icon: "link", disabled: true, separatorBefore: true, run: () => {} },
];

/** 测试环境没有 DOM：只搭归还焦点用到的那几样。 */
class FakeElement {
  isConnected = true;
  focus = vi.fn();
}

afterEach(() => {
  closeMenu();
  vi.unstubAllGlobals();
});

describe("右键菜单的键盘", () => {
  it("↑ / ↓ 逐项走，到头绕回；Home / End 到首尾", () => {
    expect(menuKeyTarget("ArrowDown", 0, 3)).toBe(1);
    expect(menuKeyTarget("ArrowDown", 2, 3)).toBe(0);
    expect(menuKeyTarget("ArrowUp", 0, 3)).toBe(2);
    expect(menuKeyTarget("Home", 2, 3)).toBe(0);
    expect(menuKeyTarget("End", 0, 3)).toBe(2);
    expect(menuKeyTarget("Enter", 0, 3)).toBeNull();
  });

  it("焦点还没进菜单时，↓ 到第一项、↑ 到最后一项", () => {
    expect(menuKeyTarget("ArrowDown", -1, 3)).toBe(0);
    expect(menuKeyTarget("ArrowUp", -1, 3)).toBe(2);
  });

  it("关掉时焦点还给打开它的元素；那个元素没了就不还", () => {
    const opener = new FakeElement();
    vi.stubGlobal("HTMLElement", FakeElement);
    vi.stubGlobal("document", { activeElement: opener });
    openMenu(0, 0, items);
    closeMenu();
    expect(opener.focus).toHaveBeenCalledOnce();

    openMenu(0, 0, items);
    opener.isConnected = false;
    closeMenu();
    expect(opener.focus).toHaveBeenCalledOnce();
  });

  it("每一项都是 menuitem，分隔线是 separator", () => {
    vi.stubGlobal("document", { activeElement: null });
    vi.stubGlobal("HTMLElement", FakeElement);
    openMenu(0, 0, items);
    const html = renderToStaticMarkup(createElement(MenuHost));
    expect(html.match(/role="menuitem"/g)).toHaveLength(2);
    expect(html.match(/role="separator"/g)).toHaveLength(1);
  });
});

/** `focus()` 会真的改 `document.activeElement` 的假页面；`gone` 的元素聚焦不上（和浏览器一样）。 */
function page() {
  const doc: { activeElement: unknown; body: unknown } = { activeElement: null, body: null };
  class Node {
    focus = vi.fn(() => {
      if (!this.gone) doc.activeElement = this;
    });
    constructor(public gone = false) {}
  }
  class SvgNode extends Node {}
  doc.body = new Node();
  doc.activeElement = doc.body;
  vi.stubGlobal("document", doc);
  vi.stubGlobal("HTMLElement", Node);
  vi.stubGlobal("SVGElement", SvgNode);
  const items = [new Node(), new Node(), new Node()];
  const menu = { querySelectorAll: () => items, contains: (node: unknown) => items.includes(node as Node) } as unknown as HTMLElement;
  const el = (node: Node) => node as unknown as HTMLElement;
  const press = (key: string, close = () => {}, repeat = false) => {
    const preventDefault = vi.fn();
    onMenuKeyDown({ key, repeat, currentTarget: menu, target: doc.activeElement, preventDefault } as unknown as KeyboardEvent<HTMLElement>, close);
    return preventDefault.mock.calls.length > 0;
  };
  return { doc, Node, SvgNode, items, menu, el, press };
}

describe("菜单的焦点：切换菜单、画布右键菜单共用", () => {
  it("打开时进第一项，方向键在能选的项里走", () => {
    const { doc, items, menu, press } = page();
    enterMenu(menu, null);
    expect(doc.activeElement).toBe(items[0]);
    expect(press("ArrowDown")).toBe(true);
    expect(doc.activeElement).toBe(items[1]);
    press("End");
    press("ArrowDown");
    expect(doc.activeElement).toBe(items[0]);
    expect(press("a")).toBe(false);
  });

  it("按着回车不放不会选中第一项；Tab 当场关掉、不拦浏览器往下走", () => {
    const { menu, press } = page();
    const close = vi.fn();
    enterMenu(menu, null);
    expect(press("Enter", close, true)).toBe(true);
    expect(press("Enter", close)).toBe(false);
    expect(close).not.toHaveBeenCalled();
    expect(press("Tab", close)).toBe(false);
    expect(close).toHaveBeenCalledOnce();
  });

  it("关掉时还给打开它的元素，连线这样的 SVG 元素也算；它没了就给备用的", () => {
    const { doc, Node, SvgNode, menu, el } = page();
    const fallback = new Node();
    for (const opener of [new Node(), new SvgNode()]) {
      enterMenu(menu, null);
      leaveMenu(menu, el(opener), el(fallback));
      expect(doc.activeElement).toBe(opener);
    }
    for (const opener of [el(new Node(true)), doc.body as HTMLElement, null]) {
      enterMenu(menu, null);
      leaveMenu(menu, opener, el(fallback));
      expect(doc.activeElement).toBe(fallback);
    }
  });

  it("期间焦点已经去了菜单以外的地方，不抢回来", () => {
    const { doc, Node, menu, el } = page();
    const elsewhere = new Node();
    const opener = new Node();
    elsewhere.focus();
    leaveMenu(menu, el(opener), null);
    expect(doc.activeElement).toBe(elsewhere);
    expect(opener.focus).not.toHaveBeenCalled();
  });

  it("笔记本切换菜单里每个按钮都是 menuitem", () => {
    const record: WorkspaceRecord = { id: "a", kind: "opfs", name: "甲本", location: "甲本", addedAt: 0, lastOpenedAt: 0 };
    const props = {
      library: getLibrary(),
      ui: getUi(),
      scope: { kind: "all" },
      tab: "files",
      activeId: null,
      workspace: record,
      workspaces: [record],
      switcherOpen: true,
      entries: { localFolder: true, browserWorkspace: true, uploadFolder: true },
      onImportGithub: () => {},
      inboxPending: 0,
      updateView: updateViewFor(null),
    } as unknown as SidebarProps;
    const html = renderToStaticMarkup(createElement(Sidebar, props));
    const menu = html.slice(html.indexOf('class="workspace__menu"'), html.indexOf("<aside"));
    expect(menu.match(/<button/g)).toHaveLength(6);
    expect(menu.match(/role="menuitem"/g)).toHaveLength(6);
  });

  it('每个 role="menu" 都接了方向键', () => {
    const src = new URL("../", import.meta.url);
    const menus = readdirSync(src, { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".tsx"))
      .flatMap((name) => readFileSync(new URL(name, src), "utf8").match(/<div[^<]*role="menu"[^<]*/g) ?? []);
    expect(menus).toHaveLength(3);
    for (const tag of menus) expect(tag).toContain("onMenuKeyDown(event, ");
  });
});

describe("点切换菜单外面", () => {
  function watch() {
    const listeners = new Map<string, (event: unknown) => void>();
    const doc = { activeElement: { tagName: "BUTTON" } };
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", {
      addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
      removeEventListener: (type: string) => listeners.delete(type),
    });
    const region = (...nodes: string[]) => ({ current: { contains: (node: unknown) => nodes.includes(node as string) } as unknown as Element });
    const close = vi.fn();
    const stop = watchOutsidePress([region("菜单项", "菜单空处"), region("笔记本名", "箭头")], close);
    return { doc, listeners, close, stop };
  }

  it("点外面收起；点菜单里、点笔记本名按钮都不算外面", () => {
    const { listeners, close, stop } = watch();
    for (const target of ["菜单项", "菜单空处", "笔记本名", "箭头"]) listeners.get("pointerdown")!({ target });
    expect(close).not.toHaveBeenCalled();
    listeners.get("pointerdown")!({ target: "正文" });
    expect(close).toHaveBeenCalledOnce();
    stop();
    expect(listeners.size).toBe(0);
  });

  it("点进 HTML 笔记的 iframe 也收起，切到别的窗口不收", () => {
    const { doc, listeners, close } = watch();
    listeners.get("blur")!({});
    expect(close).not.toHaveBeenCalled();
    doc.activeElement = { tagName: "IFRAME" };
    listeners.get("blur")!({});
    expect(close).toHaveBeenCalledOnce();
  });

  it("侧栏接上了它；桌面版菜单开着时标题栏不是拖动区", () => {
    const sidebar = readFileSync(new URL("./Sidebar.tsx", import.meta.url), "utf8");
    expect(sidebar).toContain("watchOutsidePress([switcherRef, switcherButtonRef]");
    const css = readFileSync(new URL("../styles/app.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.app--desktop:has\(\.workspace__menu\) :is\(\.sidebar__head, \.tabbar, \.tabbar__scroll, \.outline__head\) \{\s*-webkit-app-region: no-drag;/);
  });
});
