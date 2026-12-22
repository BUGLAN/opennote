import { useEffect, type RefObject } from "react";

const FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

/** 焦点陷阱：Tab 只在 `root` 里循环，不会跑到弹窗背后。 */
export function trapTab(event: Pick<KeyboardEvent, "key" | "shiftKey" | "preventDefault">, root: HTMLElement): void {
  if (event.key !== "Tab") return;
  const nodes = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((node) => node.getClientRects().length > 0);
  if (!nodes.length) {
    event.preventDefault();
    return;
  }
  const first = nodes[0];
  const last = nodes[nodes.length - 1];
  const active = document.activeElement;
  if (event.shiftKey && (active === first || active === root)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

/** 弹窗可以叠（设置里再弹确认框），键盘只归最上面那个；正在退场的不算。 */
export function isTopOverlay(root: HTMLElement): boolean {
  const open = [...document.querySelectorAll<HTMLElement>(".overlay-root")].filter((node) => !node.closest("[inert]"));
  return open[open.length - 1] === root;
}

/** 打开时把焦点收进弹窗，关掉后还给原来的元素；期间焦点已经去了别处就不抢。 */
export function useDialogFocus(ref: RefObject<HTMLElement | null>, open = true): void {
  useEffect(() => {
    const dialog = ref.current;
    if (!open || !dialog) return;
    const previous = document.activeElement;
    if (!dialog.contains(previous)) dialog.focus({ preventScroll: true });
    return () => {
      const active = document.activeElement;
      if (active !== document.body && !dialog.contains(active)) return;
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [ref, open]);
}
