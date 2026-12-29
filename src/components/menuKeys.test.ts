import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { menuKeyTarget } from "./menuKeys";
import { closeMenu, MenuHost, openMenu, type MenuItem } from "./Overlays";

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
