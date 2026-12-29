import { useLayoutEffect, type KeyboardEvent, type RefObject } from "react";
import { flushSync } from "react-dom";
import { isEditableTarget } from "../lib/appCommands";

/** 菜单里方向键的落点（WAI-ARIA 的 menu 模式，到头绕回）；`null` = 不是菜单的键。`count` 只数能选的项。 */
export function menuKeyTarget(key: string, index: number, count: number): number | null {
  if (key === "ArrowDown") return (index + 1) % count;
  if (key === "ArrowUp") return index <= 0 ? count - 1 : index - 1;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

function choices(menu: HTMLElement): HTMLElement[] {
  return [...menu.querySelectorAll<HTMLElement>("button:not([disabled])")];
}

/** 菜单刚打开：焦点进第一项。`opener` 是打开之前焦点所在的元素。 */
export function enterMenu(menu: HTMLElement, opener: Element | null): void {
  // 触屏上正打着字：焦点一离开软键盘就收起，窗口跟着变高，右键菜单会立刻被自己的 resize 关掉。
  if (isEditableTarget(opener) && window.matchMedia("(pointer: coarse)").matches) return;
  choices(menu)[0]?.focus({ preventScroll: true });
}

/** 菜单关掉：焦点还给 `opener`，它已经没了就给 `fallback`；期间焦点去了菜单以外的地方就不抢。 */
export function leaveMenu(menu: HTMLElement, opener: Element | null, fallback: HTMLElement | null): void {
  const active = document.activeElement;
  if (active && active !== document.body && !menu.contains(active)) return;
  // 画布的连线是 SVG 元素，也能有焦点。
  if (opener !== document.body && (opener instanceof HTMLElement || opener instanceof SVGElement)) {
    opener.focus({ preventScroll: true });
    if (document.activeElement === opener) return;
  }
  fallback?.focus({ preventScroll: true });
}

/** 挂在 `role="menu"` 上的 `onKeyDown`。Esc 不在这里：各菜单自己在 window 上听，焦点不在菜单里也要能关。 */
export function onMenuKeyDown(event: KeyboardEvent<HTMLElement>, close: () => void): void {
  if (event.key === "Tab") {
    // 不拦：焦点先还回去，浏览器再从那里走到下一个。所以要当场关完，不能等下一次渲染。
    flushSync(close);
    return;
  }
  if (event.key === "Enter" && event.repeat) {
    // 按着打开菜单的那一下回车不放，不能顺手选中第一项。
    event.preventDefault();
    return;
  }
  const buttons = choices(event.currentTarget);
  const target = menuKeyTarget(event.key, buttons.indexOf(event.target as HTMLElement), buttons.length);
  if (target === null) return;
  event.preventDefault();
  buttons[target].focus();
}

/**
 * 开关是组件状态的菜单用它管焦点：`open` 有值时进菜单，变空或换成另一个时还回去。
 * 归还发生在提交的那一刻，早于同一次渲染里新弹出的对话框、输入框取焦点。
 */
export function useMenuFocus(ref: RefObject<HTMLElement | null>, open: unknown, fallback: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!open || !menu) return;
    const opener = document.activeElement;
    enterMenu(menu, opener);
    return () => leaveMenu(menu, opener, fallback.current);
  }, [ref, open, fallback]);
}

/**
 * 点菜单外面就调 `close`，返回取消监听的函数。`inside` 里是不算外面的元素：菜单自己，和开关它的按钮
 * （点按钮由按钮自己的 click 来关；这里先关了，会被那一下 click 又打开）。
 * 不拦这一下点击：点到的东西照常有反应，焦点也照常过去。
 */
export function watchOutsidePress(inside: readonly RefObject<Element | null>[], close: () => void): () => void {
  const onPointerDown = (event: PointerEvent): void => {
    if (!inside.some((ref) => ref.current?.contains(event.target as Node))) close();
  };
  const onBlur = (): void => {
    // 点进 HTML 笔记的 iframe，外面收不到 pointerdown，只知道焦点进去了。切到别的窗口不算。
    if (document.activeElement?.tagName === "IFRAME") close();
  };
  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("blur", onBlur);
  return () => {
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("blur", onBlur);
  };
}
