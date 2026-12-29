import { useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { Id } from "../data/types";
import { menuStore } from "./Overlays";
import { isTreeKey, neighborKey, tabStopIndex, treeKeyAction, type TreeKeyRow } from "./treeKeys";
import { rowKeyOf } from "./virtualRows";

/*
 * 侧栏两棵树（文件、标签）共用的焦点和方向键。规则在 `treeKeys.ts`，这里只管 React 和 DOM。
 *
 * 行元素是 `[data-row-key] > [role="treeitem"]`。
 */

export interface TreeFocus {
  /** 焦点在哪一行（行本身或行里的「更多」）；不在树里是 `null`。 */
  focusedKey: string | null;
  setFocusedKey: (key: string | null) => void;
  /** 整棵树唯一能用 Tab 走到的那行。 */
  tabStop: number;
  /** 铺在树元素上。 */
  focusProps: { onFocus: (event: FocusEvent) => void; onBlur: (event: FocusEvent) => void };
}

export function useTreeFocus(rows: readonly TreeKeyRow[], currentKey: string | null): TreeFocus {
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const tabStop = useMemo(() => tabStopIndex(rows, focusedKey, currentKey), [rows, focusedKey, currentKey]);
  const focusProps = useMemo<TreeFocus["focusProps"]>(
    () => ({
      onFocus: (event) => setFocusedKey(rowKeyOf(event.target)),
      onBlur: (event) => {
        // 焦点去了树里的另一行：由那一行的 focus 接手，这里先清掉会把它卸载。
        if (event.relatedTarget && event.currentTarget.contains(event.relatedTarget)) return;
        // 只是切走了窗口：焦点还在原来那行上，回来要接着用。
        if (event.currentTarget.contains(document.activeElement)) return;
        setFocusedKey(null);
      },
    }),
    [],
  );
  return { focusedKey, setFocusedKey, tabStop, focusProps };
}

/** 返回树元素的 `onKeyDown`；有焦点的行没了时，也由它把焦点交给旁边那行。 */
export function useTreeKeys(
  rows: readonly TreeKeyRow[],
  { focusedKey, setFocusedKey, tabStop }: TreeFocus,
  {
    listRef,
    showRow,
    expand,
    collapse,
    onMove,
  }: {
    listRef: RefObject<HTMLElement | null>;
    /** 把第几行滚进可视区。 */
    showRow: (index: number) => void;
    expand: (id: Id) => void;
    collapse: (id: Id) => void;
    /** 方向键把焦点从 `from` 移到了 `to`。给了它的树能多选：按着 Shift 是连选（`extend`）。 */
    onMove?: (from: string | null, to: string, extend: boolean) => void;
  },
): (event: KeyboardEvent) => void {
  const focusRow = (key: string): void => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(key)}"] > [role="treeitem"]`)
      ?.focus({ preventScroll: true });
  };

  /*
   * 有焦点的行没了（被删、被改名、被同步掉），浏览器把焦点丢给 body：交给旁边那行。
   * 分两拍：先换停留点，让那行一定在 DOM 里，下一次渲染再聚焦。
   */
  const focusedIndex = useRef(-1);
  const refocus = useRef(false);
  useLayoutEffect(() => {
    if (focusedKey === null) return;
    const index = rows.findIndex((row) => row.key === focusedKey);
    if (index < 0) {
      refocus.current = document.activeElement === document.body;
      setFocusedKey(neighborKey(rows, focusedIndex.current));
      return;
    }
    focusedIndex.current = index;
    if (!refocus.current) return;
    refocus.current = false;
    focusRow(focusedKey);
  }, [rows, focusedKey]);

  return (event) => {
    // 只管焦点就在行上的时候：行里的「更多」按钮有自己的键。
    if (!(event.target instanceof HTMLElement) || event.target.getAttribute("role") !== "treeitem") return;
    if (event.ctrlKey || event.metaKey || event.altKey || !isTreeKey(event.key)) return;
    if (event.shiftKey && (!onMove || event.key === "ArrowLeft" || event.key === "ArrowRight")) return;
    if (menuStore.get()) return;
    event.preventDefault();
    const action = treeKeyAction(rows, tabStop, event.key);
    if (action?.kind === "expand") expand(action.id);
    else if (action?.kind === "collapse") collapse(action.id);
    else if (action) {
      // 先滚过去、把那行渲染出来，再聚焦：目标可能远在可视区外，还没有 DOM。
      const { key } = rows[action.index];
      flushSync(() => {
        showRow(action.index);
        setFocusedKey(key);
        onMove?.(rows[tabStop]?.key ?? null, key, event.shiftKey);
      });
      focusRow(key);
    }
  };
}
