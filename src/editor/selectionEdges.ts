/**
 * 多行选区的左右边：固定贴着普通段落的文字边缘。
 *
 * CodeMirror 画跨行选区时，整块的左右边取自「当前渲染出来的第一个 `.cm-line`」的内边距。
 * 第一行恰好是引用、代码块、表格这类自带缩进的行时，后面所有普通段落的色块都会跟着缩进
 * （实测引用开头的笔记，每行文字的头 12px 不在色块里）。CodeMirror 没有给这两条边留配置，
 * `drawSelection()` 画色块只走公开的 `RectangleMarker.forRange`，所以在这里包一层把边改回来。
 *
 * 引用和代码块自己的缩进由 `editor.css` 用底色盖住（`--line-start` 那一条），两边合起来各行都对齐文字。
 */
import { RectangleMarker, type EditorView } from "@codemirror/view";

/** 普通段落 `.cm-line` 的左右内边距，与 `editor.css` 顶部的 `.cm-editor .cm-line` 一致。 */
const LINE_PADDING = 2;

interface LinePadding {
  paddingLeft: string;
  paddingRight: string;
  textIndent: string;
}

interface Span {
  left: number;
  width: number;
}

/** 第一行的内边距让整块的左右边比普通段落多缩进了多少（算法同 CodeMirror 的 `rectanglesForRange`）。 */
export function edgeDrift(line: LinePadding): { left: number; right: number } {
  return {
    left: Number.parseInt(line.paddingLeft) + Math.min(0, Number.parseInt(line.textIndent)) - LINE_PADDING,
    right: Number.parseInt(line.paddingRight) - LINE_PADDING,
  };
}

/** 只移动贴在整块左右边上的那些边；从文字中间开始或结束的边不动。 */
export function alignSpan(span: Span, edges: Span, drift: { left: number; right: number }): Span {
  const onLeft = Math.abs(span.left - (edges.left + LINE_PADDING + drift.left)) < 0.01;
  const onRight = Math.abs(span.left + span.width - (edges.left + edges.width - LINE_PADDING - drift.right)) < 0.01;
  const left = onLeft ? span.left - drift.left : span.left;
  const right = span.left + span.width + (onRight ? drift.right : 0);
  return { left, width: right - left };
}

function alignMarkers(view: EditorView, className: string, markers: readonly RectangleMarker[]): readonly RectangleMarker[] {
  const line = view.contentDOM.querySelector(".cm-line");
  if (!line) return markers;
  const drift = edgeDrift(getComputedStyle(line));
  if (drift.left === 0 && drift.right === 0) return markers;
  const content = view.contentDOM.getBoundingClientRect();
  const scroller = view.scrollDOM.getBoundingClientRect();
  const edges = { left: content.left - scroller.left + view.scrollDOM.scrollLeft * view.scaleX, width: content.width };
  return markers.map((marker) => {
    if (marker.width === null) return marker;
    const { left, width } = alignSpan({ left: marker.left, width: marker.width }, edges, drift);
    return new RectangleMarker(className, left, marker.top, width, marker.height);
  });
}

const forRange = RectangleMarker.forRange;
RectangleMarker.forRange = (view, className, range) => {
  const markers = forRange.call(RectangleMarker, view, className, range);
  return range.empty ? markers : alignMarkers(view, className, markers);
};
