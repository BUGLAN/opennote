import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";

/*
 * 定高行的可视区渲染（侧栏文件树在用）。
 *
 * 列表本身撑到全部行的总高，滚动条和以前一样；真正挂在 DOM 里的只有可视区上下多一点的行，
 * 每行按序号绝对定位。滚动容器是列表的祖先，列表上面还可以有别的内容。
 */

/** 与 `app.css` 的 `.tree__slot` 高度一致。 */
export const ROW_HEIGHT = 27;
export const ROW_GAP = 1;
export const ROW_PITCH = ROW_HEIGHT + ROW_GAP;

/** 可视区上下各多渲染几行：滚动时先有内容；按 Tab 走到边上也还有下一行可去。 */
const OVERSCAN = 12;
/** 范围按这么多行一档地动，不必每滚过一行就重渲染一次。 */
const STEP = 8;

export interface RowRange {
  start: number;
  /** 不含。 */
  end: number;
}

/** 首次渲染时还量不到容器，先给够一屏。 */
const INITIAL_RANGE: RowRange = { start: 0, end: 40 };

export function listHeight(count: number): number {
  return count > 0 ? count * ROW_PITCH - ROW_GAP : 0;
}

/** `offset` = 列表顶边已经滚出可视区多少（还没滚到列表时是负数）。 */
export function rangeAt(offset: number, viewport: number, count: number): RowRange {
  const clamp = (value: number): number => Math.min(count, Math.max(0, value));
  const first = clamp(Math.floor(offset / ROW_PITCH) - OVERSCAN);
  const last = clamp(Math.ceil((offset + viewport) / ROW_PITCH) + OVERSCAN);
  return { start: Math.floor(first / STEP) * STEP, end: clamp(Math.ceil(last / STEP) * STEP) };
}

/**
 * 要挂在 DOM 里的行号（升序）。范围之外还留着：
 * - 第一行和最后一行：Tab / Shift+Tab 从列表外走进来时，落点和全部渲染时一样；
 * - 有焦点的那行和它的上下邻居：滚远了焦点不丢，再按 Tab 仍然走到相邻的行；
 * - 正在拖的那行：拖拽源从 DOM 里消失，浏览器就不再发 `dragend`。
 */
export function mountedRows(range: RowRange, count: number, focused: number, dragged: number): number[] {
  const rows = new Set<number>();
  for (let index = range.start; index < Math.min(range.end, count); index += 1) rows.add(index);
  const extra = [0, count - 1, dragged];
  if (focused >= 0) extra.push(focused - 1, focused, focused + 1);
  for (const index of extra) if (index >= 0 && index < count) rows.add(index);
  return [...rows].sort((a, b) => a - b);
}

/**
 * 行数组换了以后要滚多少行，眼前的内容才不动（上面多出或少掉了行）。
 *
 * 浏览器自带的滚动锚定对绝对定位的行不起作用，这里照它的规则补上：
 * 以可视区里第一个还在的行为准。`ignore` 是正在写的笔记，它自己会往上挪，不能当锚点。
 */
export function anchorShift(
  before: readonly { key: string }[],
  after: readonly { key: string }[],
  visible: RowRange,
  ignore: string | null,
): number {
  for (let index = Math.max(0, visible.start); index < Math.min(visible.end, before.length); index += 1) {
    const { key } = before[index];
    if (key === ignore) continue;
    if (after[index]?.key === key) return 0;
    const moved = after.findIndex((row) => row.key === key);
    if (moved >= 0) return moved - index;
  }
  return 0;
}

export interface VirtualRows {
  listRef: RefObject<HTMLDivElement | null>;
  /** 要渲染的行号，升序。 */
  indices: number[];
  /** 铺在列表元素上：记住焦点和拖拽在哪一行（行元素要带 `data-row-key`）。 */
  holdProps: {
    onFocus: (event: React.FocusEvent) => void;
    onBlur: (event: React.FocusEvent) => void;
    onDragStart: (event: React.DragEvent) => void;
    onDragEnd: () => void;
  };
}

function rowKeyOf(target: EventTarget): string | null {
  return target instanceof Element ? (target.closest<HTMLElement>("[data-row-key]")?.dataset.rowKey ?? null) : null;
}

export function useVirtualRows(
  rows: readonly { key: string }[],
  { scroller: scrollerSelector, editingKey }: { scroller: string; editingKey: string | null },
): VirtualRows {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [range, setRange] = useState(INITIAL_RANGE);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [draggedKey, setDraggedKey] = useState<string | null>(null);

  /** 最近一次量到的几何：列表在滚动内容里的位置、可视高度、滚动位置。 */
  const geometry = useRef({ listTop: 0, viewport: 0, scrollTop: 0 });
  const observer = useRef<{ scroller: HTMLElement; resize: ResizeObserver; watched: Element[] } | null>(null);
  const rowsRef = useRef(rows);

  const update = useCallback((): void => {
    const scroller = observer.current?.scroller;
    if (!scroller) return;
    const { listTop, viewport } = geometry.current;
    geometry.current.scrollTop = scroller.scrollTop;
    const next = rangeAt(scroller.scrollTop - listTop, viewport, rowsRef.current.length);
    setRange((current) => (current.start === next.start && current.end === next.end ? current : next));
  }, []);

  useLayoutEffect(() => {
    const list = listRef.current;
    const scroller = list?.closest<HTMLElement>(scrollerSelector);
    if (!list || !scroller) throw new Error(`文件树不在滚动容器 ${scrollerSelector} 里`);
    // 滚动和尺寸变化都在绘制之前同步渲染，新露出来的那几行不会晚一帧。
    const onScroll = (): void => flushSync(update);
    const resize = new ResizeObserver(() => {
      const top = list.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      geometry.current = { listTop: top + scroller.scrollTop, viewport: scroller.clientHeight, scrollTop: scroller.scrollTop };
      flushSync(update);
    });
    observer.current = { scroller, resize, watched: [] };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      resize.disconnect();
      observer.current = null;
    };
  }, [scrollerSelector, update]);

  /*
   * 列表上面的内容（星标分区之类）一变高，列表就跟着挪：盯住滚动容器和排在前面的兄弟元素。
   * 兄弟元素增减时重新登记一遍 —— 刚登记的元素会立刻回调一次，正好重量。
   */
  useLayoutEffect(() => {
    const current = observer.current;
    if (!current) return;
    const watched: Element[] = [current.scroller];
    for (let node = listRef.current?.previousElementSibling; node; node = node.previousElementSibling) watched.push(node);
    if (watched.length === current.watched.length && watched.every((node, index) => node === current.watched[index])) return;
    current.resize.disconnect();
    for (const node of watched) current.resize.observe(node);
    current.watched = watched;
  });

  useLayoutEffect(() => {
    const before = rowsRef.current;
    rowsRef.current = rows;
    const scroller = observer.current?.scroller;
    if (!scroller || before === rows) return;
    const { listTop, viewport, scrollTop } = geometry.current;
    const offset = scrollTop - listTop;
    if (offset > 0) {
      const visible = { start: Math.floor(offset / ROW_PITCH), end: Math.ceil((offset + viewport) / ROW_PITCH) };
      const shift = anchorShift(before, rows, visible, editingKey);
      if (shift) scroller.scrollTop += shift * ROW_PITCH;
    }
    update();
  }, [rows, editingKey, update]);

  const indices = useMemo(() => {
    const indexOf = (key: string | null): number => (key === null ? -1 : rows.findIndex((row) => row.key === key));
    return mountedRows(range, rows.length, indexOf(focusedKey), indexOf(draggedKey));
  }, [rows, range, focusedKey, draggedKey]);

  const holdProps = useMemo<VirtualRows["holdProps"]>(
    () => ({
      onFocus: (event) => setFocusedKey(rowKeyOf(event.target)),
      onBlur: (event) => {
        // 焦点去了列表里的另一行：由那一行的 focus 接手，这里先清掉会把它卸载。
        if (event.relatedTarget && event.currentTarget.contains(event.relatedTarget)) return;
        // 只是切走了窗口：焦点还在原来那行上，回来要接着用。
        if (event.currentTarget.contains(document.activeElement)) return;
        setFocusedKey(null);
      },
      onDragStart: (event) => setDraggedKey(rowKeyOf(event.target)),
      onDragEnd: () => setDraggedKey(null),
    }),
    [],
  );

  return { listRef, indices, holdProps };
}
