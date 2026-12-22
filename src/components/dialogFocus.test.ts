import { afterEach, describe, expect, it, vi } from "vitest";
import { isTopOverlay, trapTab } from "./dialogFocus";

/** 测试环境没有 DOM：只搭这两个函数用到的那几样。 */
function overlay(inert = false): HTMLElement {
  return { closest: () => (inert ? {} : null) } as unknown as HTMLElement;
}

function button(): HTMLElement {
  return { getClientRects: () => [{}], focus: vi.fn() } as unknown as HTMLElement;
}

afterEach(() => vi.unstubAllGlobals());

describe("弹窗键盘", () => {
  it("叠着的弹窗只有最上面那个响应，退场中的不算", () => {
    const settings = overlay();
    const confirm = overlay();
    vi.stubGlobal("document", { querySelectorAll: () => [settings, confirm, overlay(true)] });
    expect(isTopOverlay(confirm)).toBe(true);
    expect(isTopOverlay(settings)).toBe(false);
  });

  it("Tab 到最后一个再按回到第一个，Shift+Tab 反过来", () => {
    const [first, middle, last] = [button(), button(), button()];
    const root = { querySelectorAll: () => [first, middle, last] } as unknown as HTMLElement;
    const press = (activeElement: HTMLElement, shiftKey: boolean) => {
      vi.stubGlobal("document", { activeElement });
      const preventDefault = vi.fn();
      trapTab({ key: "Tab", shiftKey, preventDefault }, root);
      return preventDefault.mock.calls.length > 0;
    };
    expect(press(last, false)).toBe(true);
    expect(first.focus).toHaveBeenCalledOnce();
    expect(press(root, true)).toBe(true);
    expect(last.focus).toHaveBeenCalledOnce();
    expect(press(middle, false)).toBe(false);
  });
});
