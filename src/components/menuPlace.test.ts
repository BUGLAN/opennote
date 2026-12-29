import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MENU_MARGIN, placeMenu } from "./menuPlace";

afterEach(() => vi.unstubAllGlobals());

/** 测试环境没有 DOM：只搭量尺寸用到的那几样。 */
function place(at: [number, number], [offsetWidth, offsetHeight]: [number, number], [innerWidth, innerHeight]: [number, number]) {
  vi.stubGlobal("window", { innerWidth, innerHeight });
  const { x, y } = placeMenu({ offsetWidth, offsetHeight } as HTMLElement, { x: at[0], y: at[1] });
  return [x, y];
}

describe("右键菜单放在哪", () => {
  it("放得下：左上角就是鼠标位置", () => {
    expect(place([580, 243], [152, 259], [1280, 773])).toEqual([580, 243]);
  });

  it("★ 靠下、靠右、右下角：整个收回窗口里", () => {
    expect(place([708, 703], [152, 259], [1280, 773])).toEqual([708, 506]);
    expect(place([1276, 443], [152, 259], [1280, 773])).toEqual([1120, 443]);
    expect(place([1279, 772], [152, 259], [1280, 773])).toEqual([1120, 506]);
  });

  it("★ 展开颜色后变高、变宽：同一个鼠标位置再往回收一截", () => {
    expect(place([1030, 723], [152, 224], [1280, 773])).toEqual([1030, 541]);
    expect(place([1100, 723], [236, 259], [1280, 773])).toEqual([1036, 506]);
  });

  it("窗口放不下整个菜单：贴住上边和左边，不跑到负坐标", () => {
    expect(place([100, 150], [236, 259], [200, 200])).toEqual([MENU_MARGIN, MENU_MARGIN]);
  });
});

/** 样式和接线没有 DOM 可跑，直接读源码守住。 */
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const rule = (css: string, selector: string) => css.split(`\n${selector} {`)[1]?.split("}")[0];

describe("菜单不出窗口：样式和接线", () => {
  const canvasCss = read("../styles/canvas.css");

  it.each([
    [".menu", read("../styles/app.css")],
    [".canvas-menu", canvasCss],
  ])("★ %s 在矮窗口里收住高度、自己滚", (selector, css) => {
    expect(rule(css, selector)).toContain(`max-height: calc(100dvh - ${MENU_MARGIN * 2}px)`);
    expect(rule(css, selector)).toContain("overflow-y: auto");
  });

  it("★ 画布菜单展开颜色后重新放一次", () => {
    expect(read("../canvas/CanvasView.tsx")).toMatch(/placeMenu\(el, menu\);[\s\S]{0,160}\}, \[menu, colorMenuOpen\]\);/);
  });

  it("★ 画布菜单项的命中区不外扩：外扩会盖住相邻的项，点下边缘点到下一项", () => {
    expect(canvasCss).not.toContain(".canvas-menu__item::before");
    // 色块外扩的 4px 正好到色块之间 8px 间距的一半。
    expect(rule(canvasCss, ".canvas-menu__swatch::before")).toContain("inset: calc(var(--s1) * -1)");
  });
});
