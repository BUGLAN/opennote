/**
 * 空画布提示卡上的拖放（`CanvasView.tsx`，opennote/main#144）。
 *
 * 仓库里没有 DOM 测试栈，所以用 `react-dom/server` 把组件真实渲染一遍，拿到它返回的
 * 元素树，再从落点元素沿祖先逐层调用处理函数 —— 和浏览器里事件冒泡经过的是同一条链。
 */
import { describe, expect, it, vi } from "vitest";

const { notify } = vi.hoisted(() => ({ notify: vi.fn() }));
vi.mock("../lib/toast", async (original) => ({ ...(await original<typeof import("../lib/toast")>()), notify }));

import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import CanvasView, { type CanvasViewProps } from "./CanvasView";
import { CANVAS_NOTE_DRAG_MIME, parseCanvas, type CanvasFileNode } from "./types";

type Props = Record<string, unknown> & { className?: string; children?: ReactNode };
type Handler = "onDragOver" | "onDrop";

/** 渲染空画布，返回画布组件的元素树和写回的内容。 */
function mount(existing: string[]) {
  const written: string[] = [];
  const props: CanvasViewProps = {
    canvasId: "画布.canvas",
    content: "",
    onContentChange: (next) => written.push(next),
    onOpenNote: () => undefined,
    getNoteInfo: (id) => (existing.includes(id) ? { title: id, exists: true } : null),
  };
  const provider = CanvasView(props) as ReactElement<{ children: ReactElement<CanvasViewProps> }>;
  const surface = provider.props.children;
  let tree: ReactNode = null;
  const Probe = (): ReactNode => (tree = (surface.type as (props: CanvasViewProps) => ReactNode)(surface.props));
  renderToStaticMarkup(createElement(provider.type, null, createElement(Probe)));
  return {
    tree,
    files: () => parseCanvas(written.at(-1) ?? "").doc.nodes.map((node) => (node as CanvasFileNode).file),
    positions: () => parseCanvas(written.at(-1) ?? "").doc.nodes.map((node) => [node.x, node.y]),
  };
}

/** 从根到带这个类名的元素，一路上的元素；找不到返回 null。 */
function pathTo(node: ReactNode, className: string): ReactElement<Props>[] | null {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<Props>(child)) continue;
    if (child.props.className?.split(" ").includes(className)) return [child];
    const rest = pathTo(child.props.children, className);
    if (rest) return [child, ...rest];
  }
  return null;
}

/** 在这个元素上派发一次拖放事件，沿祖先冒泡；返回默认行为有没有被拦下。 */
function fire(tree: ReactNode, className: string, handler: Handler, data: Record<string, string>): boolean {
  const path = pathTo(tree, className);
  if (!path) throw new Error(`画布里没有 .${className}`);
  let prevented = false;
  const event = {
    clientX: 400,
    clientY: 300,
    dataTransfer: { types: Object.keys(data), files: [], dropEffect: "none", getData: (type: string) => data[type] ?? "" },
    preventDefault: () => (prevented = true),
  };
  for (const element of path.reverse()) (element.props[handler] as ((event: unknown) => void) | undefined)?.(event);
  return prevented;
}

const drag = (...ids: string[]) => ({ [CANVAS_NOTE_DRAG_MIME]: ids.join("\n") });

describe("空画布提示卡接住拖进来的笔记", () => {
  it.each(["canvas-empty__card", "canvas-empty__title", "canvas-btn--primary"])("★ 松手在 .%s 上，建出这篇笔记的卡片", (target) => {
    const canvas = mount(["a.md"]);
    // 不拦 dragover，浏览器就不会派发 drop。
    expect(fire(canvas.tree, target, "onDragOver", drag("a.md"))).toBe(true);
    expect(fire(canvas.tree, target, "onDrop", drag("a.md"))).toBe(true);
    expect(canvas.files()).toEqual(["a.md"]);
  });

  it("★ 一次拖多篇：每篇一张，错开不叠；落点和松手在空白处一样", () => {
    const onCard = mount(["a.md", "b.md"]);
    fire(onCard.tree, "canvas-empty__card", "onDrop", drag("a.md", "b.md"));
    const onBlank = mount(["a.md", "b.md"]);
    fire(onBlank.tree, "canvas-host", "onDrop", drag("a.md", "b.md"));

    expect(onCard.files()).toEqual(["a.md", "b.md"]);
    expect(new Set(onCard.positions().map(String)).size).toBe(2);
    expect(onCard.positions()).toEqual(onBlank.positions());
  });

  it("笔记不在当前笔记本里：不建卡，说一声", () => {
    notify.mockClear();
    const canvas = mount([]);
    fire(canvas.tree, "canvas-empty__card", "onDrop", drag("没有.md"));
    expect(canvas.files()).toEqual([]);
    expect(notify).toHaveBeenCalledWith("拖入的笔记在当前工作区里不存在");
  });

  it("和画布无关的拖动不拦", () => {
    const canvas = mount([]);
    expect(fire(canvas.tree, "canvas-empty__card", "onDragOver", { "text/plain": "x" })).toBe(false);
  });
});
