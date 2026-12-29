import { syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import type { EditorState, Text } from "@codemirror/state";

/**
 * 列表行的悬挂缩进：算出「这一行文字之前画了些什么」。
 *
 * 编辑器里列表项的标记是行内内容（缩进空格、`1.`、圆点 widget、勾选框），折行片段要对齐到
 * 首行文字，就得知道标记画出来有多宽。这里只给出**画的是什么**（纯结构，不碰 DOM，可测），
 * 宽度由 `listHang.ts` 用真实样式量出来。
 */

/** 标记里的一段：原样显示的文字、行首缩进里的制表符、换成 widget 的圆点 / 勾选框，或列表里一层引用的竖线与留白。 */
export type PrefixPart =
  | { kind: "text"; text: string }
  | { kind: "tab" }
  | { kind: "bullet"; depth: number }
  | { kind: "task" }
  | { kind: "quote" };

export interface ListHang {
  /** 文字的左缘：各级标记逐级累加（上级文字的位置 + 本级多出的缩进 + 本级标记）；列表外面的引用不算，由样式留出。 */
  column: readonly PrefixPart[];
  /** 这一行文字之前实际画出来的内容（首行向左悬出的宽度）。 */
  lead: readonly PrefixPart[];
}

export interface PrefixView {
  doc: Text;
  /** 这一处标记此刻显示源码（`showMarks`，或正被用户拆开）。 */
  showsSource(from: number, to: number): boolean;
}

/** 容器前缀：任意层引用标记与缩进。 */
const CONTAINER_RE = /^(?:[ \t]*>[ \t]?)*[ \t]*/;

function textParts(text: string): PrefixPart[] {
  return text
    .split(/(\t)/)
    .filter(Boolean)
    .map((piece) => (piece === "\t" ? { kind: "tab" } : { kind: "text", text: piece }));
}

/** `[from, to)` 是一段容器前缀：引用标记连同它后面那个空格藏着时不占宽度，其余照原样。 */
function containerText(view: PrefixView, from: number, to: number): string {
  return view.doc
    .sliceString(from, to)
    .replace(/>[ \t]?/g, (mark, offset: number) => (view.showsSource(from + offset, from + offset + 1) ? mark : ""));
}

interface ItemMarker {
  mark: SyntaxNode;
  task: SyntaxNode | null;
  /** 标记后第一个文字的位置（空项是行尾）。 */
  contentFrom: number;
}

function itemMarker(view: PrefixView, item: SyntaxNode): ItemMarker | null {
  const mark = item.getChild("ListMark");
  if (!mark) return null;
  const line = view.doc.lineAt(mark.from);
  const task = item.getChild("Task")?.getChild("TaskMarker") ?? null;
  if (task && task.from <= line.to) {
    const rest = view.doc.sliceString(task.to, line.to);
    return { mark, task, contentFrom: task.to + rest.length - rest.trimStart().length };
  }
  const next = mark.nextSibling;
  return { mark, task: null, contentFrom: next && next.from <= line.to ? next.from : line.to };
}

function parentItem(item: SyntaxNode): SyntaxNode | null {
  let node = item.parent;
  while (node && node.name !== "ListItem") node = node.parent;
  return node;
}

/** 节点与它所在的列表项之间隔着的引用，每层一段；不在列表里时是外面的每一层引用。 */
function quotesAbove(inner: SyntaxNode): PrefixPart[] {
  const parts: PrefixPart[] = [];
  for (let node = inner.parent; node && node.name !== "ListItem"; node = node.parent) {
    if (node.name === "Blockquote") parts.push({ kind: "quote" });
  }
  return parts;
}

/** 圆点按无序列表的嵌套层数换字形。 */
export function bulletDepth(node: SyntaxNode): number {
  let depth = 0;
  for (let cur: SyntaxNode | null = node; cur; cur = cur.parent) if (cur.name === "BulletList") depth += 1;
  return Math.max(1, depth);
}

/** 本级标记画出来的样子；`source` 为真时按显示源码算。 */
function markerParts(view: PrefixView, item: SyntaxNode, marker: ItemMarker, source: boolean): PrefixPart[] {
  const { doc } = view;
  const { mark, task, contentFrom } = marker;
  const bullet = item.parent?.name === "BulletList";
  const parts: PrefixPart[] = [];
  if (task) {
    if (!bullet || source) parts.push(...textParts(doc.sliceString(mark.from, task.from)));
    parts.push({ kind: "task" }, ...textParts(doc.sliceString(task.to, contentFrom)));
    return parts;
  }
  if (bullet && !source) parts.push({ kind: "bullet", depth: bulletDepth(mark) });
  else parts.push(...textParts(doc.sliceString(mark.from, mark.to)));
  parts.push(...textParts(doc.sliceString(mark.to, contentFrom)));
  return parts;
}

/** 标记显示成 `-` 还是圆点 / 勾选框：空项还没成立，显示源码。 */
export function showsListMarkSource(view: PrefixView, item: SyntaxNode, mark: SyntaxNode): boolean {
  if (view.showsSource(mark.from, mark.to)) return true;
  const line = view.doc.lineAt(mark.to);
  if (line.text.slice(mark.to - line.from).trim()) return false;
  return view.doc.sliceString(mark.to, item.to).trim().length === 0;
}

/** 列表项首行：文字之前实际画出来的内容。 */
function firstLineLead(view: PrefixView, item: SyntaxNode, marker: ItemMarker): PrefixPart[] {
  const line = view.doc.lineAt(marker.mark.from);
  const parent = parentItem(item);
  const outer = parent && parent.from >= line.from ? itemMarker(view, parent) : null;
  const before = parent && outer ? [...firstLineLead(view, parent, outer), ...quotesAbove(item)] : [];
  const start = outer ? outer.contentFrom : line.from;
  const source = showsListMarkSource(view, item, marker.mark);
  return [
    ...before,
    ...textParts(containerText(view, start, marker.mark.from)),
    ...markerParts(view, item, marker, source),
  ];
}

/** 列表项自己那一行的缩进（不含引用标记）；与上级写在同一行时没有。 */
function ownIndent(view: PrefixView, item: SyntaxNode): string {
  const line = view.doc.lineAt(item.from);
  const parent = parentItem(item);
  if (parent && parent.from >= line.from) return "";
  return /[ \t]*$/.exec(view.doc.sliceString(line.from, item.from).replace(/>[ \t]?/g, ">"))![0];
}

/**
 * 文字左缘。标记一律按**渲染后**的样子算：`- ` 变成圆点、敲进第一个字时，文字不跟着挪。
 */
function contentColumn(view: PrefixView, item: SyntaxNode, marker: ItemMarker): PrefixPart[] {
  const parent = parentItem(item);
  const outer = parent ? itemMarker(view, parent) : null;
  const quotes = parent ? quotesAbove(item) : [];
  const before = parent && outer ? [...contentColumn(view, parent, outer), ...quotes] : [];
  // 隔着引用时，两级的缩进从不同的地方数起，不能相减。
  const indent = ownIndent(view, item).slice(parent && !quotes.length ? ownIndent(view, parent).length : 0);
  return [...before, ...textParts(indent), ...markerParts(view, item, marker, false)];
}

/** 列表、引用里的表格画在哪一列。最外层的表格没有这一条。 */
export interface TableIndent extends ListHang {
  /** 列表外面的引用有几层。 */
  outerQuotes: number;
}

/** `column` 是表格的左缘；表格与列表标记写在同一行时，`lead` 是表格左边要画的标记。 */
export function tableIndent(view: PrefixView, table: SyntaxNode): TableIndent | null {
  const item = parentItem(table);
  const marker = item && itemMarker(view, item);
  const quotes = quotesAbove(table);
  if (!item || !marker) return quotes.length ? { outerQuotes: quotes.length, column: [], lead: [] } : null;
  let outermost = item;
  for (let up = parentItem(item); up; up = parentItem(up)) outermost = up;
  const sameLine = item.from >= view.doc.lineAt(table.from).from;
  return {
    outerQuotes: quotesAbove(outermost).length,
    column: [...contentColumn(view, item, marker), ...quotes],
    lead: sameLine ? [...firstLineLead(view, item, marker), ...quotes] : [],
  };
}

/** 自带排版的块：行首空格不悬出。 */
const OWN_LAYOUT = ["FencedCode", "CodeBlock", "Table", "MathBlock"];

export interface HangingLine extends ListHang {
  from: number;
  /** 行首容器前缀的末尾；这之前的制表符要单独包成一格（见 `listHang.ts`）。 */
  contentFrom: number;
  /** 引用与列表标记写在同一行（`- > 甲`）时，标记后面要给竖线留的位置，每层一处。 */
  quoteSpaces: readonly number[];
}

/** 视口里每个列表行的悬挂缩进，按行首位置升序。同一行属于多层列表项时以最里层为准。 */
export function listHangs(state: EditorState, view: PrefixView, from: number, to: number): HangingLine[] {
  const { doc } = view;
  const lines = new Map<number, HangingLine>();
  syntaxTree(state).iterate({
    from,
    to,
    enter: ({ name, node }) => {
      // 先进列表项、后进它里面的引用：引用盖住的每一行，文字再往右让出一层。
      if (name === "Blockquote") {
        const item = parentItem(node);
        if (!item) return;
        const first = doc.lineAt(node.from);
        const last = doc.lineAt(Math.min(node.to, to)).number;
        for (let n = Math.max(first.number, doc.lineAt(from).number); n <= last; n += 1) {
          const line = lines.get(doc.line(n).from);
          if (!line) continue;
          line.column = [...line.column, { kind: "quote" }];
          if (n > first.number || item.from < first.from) continue;
          line.lead = [...line.lead, { kind: "quote" }];
          line.quoteSpaces = [...line.quoteSpaces, line.contentFrom];
        }
        return;
      }
      if (name !== "ListItem") return;
      const marker = itemMarker(view, node);
      if (!marker) return;
      const column = contentColumn(view, node, marker);
      const first = doc.lineAt(node.from);
      lines.set(first.from, {
        from: first.from,
        contentFrom: marker.contentFrom,
        column,
        lead: firstLineLead(view, node, marker),
        quoteSpaces: lines.get(first.from)?.quoteSpaces ?? [],
      });
      const blocks = OWN_LAYOUT.flatMap((type) => node.getChildren(type));
      const last = doc.lineAt(Math.min(node.to, to)).number;
      for (let n = Math.max(first.number + 1, doc.lineAt(from).number); n <= last; n += 1) {
        const line = doc.line(n);
        const own = blocks.some((block) => line.to >= block.from && line.from <= block.to);
        const contentFrom = own ? line.from : line.from + CONTAINER_RE.exec(line.text)![0].length;
        lines.set(line.from, {
          from: line.from,
          contentFrom,
          column,
          lead: textParts(containerText(view, line.from, contentFrom)),
          quoteSpaces: [],
        });
      }
    },
  });
  return [...lines.values()].sort((a, b) => a.from - b.from);
}
