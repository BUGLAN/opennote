import { syntaxTree } from "@codemirror/language";
import { type Range, RangeSet } from "@codemirror/state";
import { BlockWrapper, Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { listHangs, type PrefixPart, type TableIndent, tableIndent } from "./listPrefix";
import { livePreviewField, prefixView, showsTableSource } from "./livePreview";
import { tableRows } from "./tableMetrics";
import { drawPrefix, QuoteSpaceWidget } from "./widgets";

const tabCell = Decoration.mark({ class: "md-li-tab" });
const quotePrefix = Decoration.mark({ class: "md-li-prefix" });
const atomic = Decoration.mark({});
const quoteSpace = Decoration.widget({ widget: new QuoteSpaceWidget(), side: -1 });

/** 引用的样式最多分三层（`editor.css` 的 `.md-quote-3`）。 */
const MAX_OUTER_QUOTES = 3;

/** 视口里画在列表、引用里的一张表格；`rows` 是每行表格内容的起点。 */
interface IndentedTable extends TableIndent {
  from: number;
  to: number;
  rows: readonly number[];
}

/** 每条引用竖线之前画了些什么。 */
const barsOf = (column: readonly PrefixPart[]) =>
  column.flatMap((part, at) => (part.kind === "quote" ? [column.slice(0, at)] : []));

/**
 * 把列表行的标记量成宽度，写进该行的 `--li-gutter`（文字左缘）与 `--li-lead`（首行悬出多少）。
 *
 * 标记画什么由 `listPrefix.ts` 按语法树给出，这里只管量，而且只管视口里的行：用真实的 widget 与正文字体
 * 排进一个看不见的容器，得到的就是正文里的宽度。结果按「画的内容」缓存，只有没见过的标记才量；
 * 单位用 em，标题行也成立。
 *
 * 列表里的引用还要画竖线，竖线的左缘就是它所在列表项的文字左缘，写进 `--li-bars`。竖线要上下连成一条，
 * 不能随各行的字号变，所以这种行的标记一律用正文字号（`.md-li-prefix`），宽度写成 px。
 *
 * 列表、引用里的表格外面包一层（`.md-table-box`），缩进和竖线都画在这一层上。渲染好的表格和就地编辑的
 * 表格行用的是同一层，里面的排版与最外层的表格完全一样，进出编辑就不会挪动。露源码时不包，按普通行画。
 *
 * 什么时候要重量：容器里常驻一段样字，它的宽度变了就是字体变了（换字体、改字号、字体刚加载完、
 * 编辑器从隐藏变可见）。`ResizeObserver` 在布局之后、绘制之前回调，不会先画出错位的一帧。
 */
export const listHang = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet = Decoration.none;
    tableBoxes: RangeSet<BlockWrapper> = RangeSet.empty;
    /** 表格行首藏起来的引用、列表前缀：光标不停在里面，免得把字打进去、把表格打出引用或列表。 */
    tablePrefixes: DecorationSet = Decoration.none;
    private readonly probe = document.createElement("div");
    private readonly rows = document.createElement("div");
    private readonly widths = new Map<string, number>();
    private measurable = false;
    /** 量宽度时的字号（px）。 */
    private em = 0;
    private readonly fontWatcher = new ResizeObserver(([entry]) => {
      this.measurable = entry.contentRect.width > 0;
      this.widths.clear();
      if (!this.measurable) return;
      this.rebuild();
      this.view.dispatch({});
    });

    constructor(private readonly view: EditorView) {
      this.probe.className = "md-li-probe";
      this.probe.setAttribute("aria-hidden", "true");
      const sample = document.createElement("span");
      sample.textContent = "0123456789. -*+";
      this.probe.append(sample, this.rows);
      view.scrollDOM.appendChild(this.probe);
      this.fontWatcher.observe(sample);
    }

    update(update: ViewUpdate) {
      const changed = update.startState.field(livePreviewField) !== update.state.field(livePreviewField);
      if (this.measurable && (changed || update.viewportChanged)) this.rebuild();
    }

    destroy() {
      this.fontWatcher.disconnect();
      this.probe.remove();
    }

    private rebuild() {
      const { state, viewport } = this.view;
      const lines = listHangs(state, prefixView(state), viewport.from, viewport.to);
      const tables = this.indentedTables();
      this.measure([...lines, ...tables].flatMap(({ column, lead }) => [column, lead, ...barsOf(column)]));
      this.tableBoxes = BlockWrapper.set(tables.map((table) => this.tableBox(table).range(table.from, table.to)));
      this.tablePrefixes = Decoration.set(
        tables.flatMap(({ rows }) =>
          rows.flatMap((start) => {
            const line = state.doc.lineAt(start);
            // 行首也算在里面，所以从上一行的换行符开始。
            return start > line.from ? [atomic.range(Math.max(0, line.from - 1), start)] : [];
          }),
        ),
      );
      const ranges: Range<Decoration>[] = [];
      for (const line of lines) {
        const lead = this.width(line.lead);
        // 行首画出来的内容比这一列还宽时，这一列跟着右移，不让行首伸到正文栏外面。
        const column = this.width(line.column);
        const gutter = Math.max(column, lead);
        const bars = barsOf(line.column).map((before) => this.bar(gutter - column + this.width(before)));
        const size = (em: number) => (bars.length ? `${(em * this.em).toFixed(2)}px` : `${em.toFixed(4)}em`);
        const style = `--li-gutter:${size(gutter)};--li-lead:${size(lead)}${bars.length ? `;--li-bars:${bars.join(",")}` : ""}`;
        ranges.push(Decoration.line({ attributes: { style } }).range(line.from));
        // 表格行的前缀在第一格里面，这里再加东西会把那一格切成两格。
        if (tables.some((table) => line.from >= table.from && line.from <= table.to)) continue;
        if (bars.length && line.contentFrom > line.from) ranges.push(quotePrefix.range(line.from, line.contentFrom));
        for (const at of line.quoteSpaces) ranges.push(quoteSpace.range(at));
        // 制表位从行的内容左缘起算，而首行向左悬出：不单独包成一格，制表符的宽度就会随悬出量变。
        const text = state.sliceDoc(line.from, line.contentFrom);
        for (let at = text.indexOf("\t"); at >= 0; at = text.indexOf("\t", at + 1)) {
          ranges.push(tabCell.range(line.from + at, line.from + at + 1));
        }
      }
      this.decorations = Decoration.set(ranges, true);
    }

    private indentedTables(): IndentedTable[] {
      const { state, viewport } = this.view;
      const view = prefixView(state);
      const tables: IndentedTable[] = [];
      syntaxTree(state).iterate({
        from: viewport.from,
        to: viewport.to,
        enter: ({ name, node }) => {
          if (name !== "Table") return;
          const indent = tableIndent(view, node);
          if (!indent || showsTableSource(state, node)) return;
          tables.push({
            ...indent,
            from: state.doc.lineAt(node.from).from,
            to: state.doc.lineAt(node.to).to,
            rows: tableRows(node).map((row) => row.from),
          });
        },
      });
      return tables;
    }

    private tableBox({ outerQuotes, column, lead }: TableIndent): BlockWrapper {
      const width = this.width(column);
      const gutter = Math.max(width, this.width(lead));
      const outer = Math.min(outerQuotes, MAX_OUTER_QUOTES);
      const layer = "calc(var(--quote-gap) + 2px)";
      const backgrounds = [
        ...barsOf(column).map((before) => this.bar(gutter - width + this.width(before))),
        ...Array.from({ length: outer }, (_, i) => `var(--quote-bar) calc(${i} * ${layer}) 0 / 2px 100% no-repeat`),
        // 与 `.md-quote::before` 一样，用纸色盖住选区色块伸进引用缩进里的那一截。
        ...(outer ? ["linear-gradient(var(--paper), var(--paper)) 0 0 / var(--line-start) 100% no-repeat"] : []),
      ];
      const start = outer ? `calc(${outer} * ${layer})` : "2px";
      // 取整像素，里面的表格线才不会糊。
      const style = [
        `--line-start:${start}`,
        `padding-left:calc(var(--line-start) + ${Math.round(gutter * this.em)}px)`,
        ...(backgrounds.length ? [`background:${backgrounds.join(",")}`] : []),
      ].join(";");
      const quoted = outer > 0 || column.some((part) => part.kind === "quote");
      return BlockWrapper.create({
        tagName: "div",
        attributes: { class: `md-table-box${quoted ? " md-table-quoted" : ""}`, style },
      });
    }

    /** 一条竖线。取整像素，1x / 1.5x 屏上才不会被抗锯齿糊掉。 */
    private bar(em: number): string {
      return `var(--quote-bar) calc(var(--line-start) + ${Math.round(em * this.em)}px) 0 / 2px 100% no-repeat`;
    }

    private width(parts: readonly PrefixPart[]): number {
      return parts.length ? this.widths.get(JSON.stringify(parts))! : 0;
    }

    private measure(prefixes: readonly (readonly PrefixPart[])[]) {
      const missing = new Map<string, HTMLElement>();
      for (const parts of prefixes) {
        const key = JSON.stringify(parts);
        if (!parts.length || this.widths.has(key) || missing.has(key)) continue;
        const row = document.createElement("span");
        row.append(...parts.map((part) => drawPrefix(part, this.view)));
        missing.set(key, row);
      }
      if (!missing.size) return;
      this.probe.style.tabSize = String(this.view.state.tabSize);
      this.rows.replaceChildren(...missing.values());
      this.em = parseFloat(getComputedStyle(this.rows).fontSize);
      for (const [key, row] of missing) this.widths.set(key, row.getBoundingClientRect().width / this.em);
      this.rows.replaceChildren();
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
    provide: (plugin) => [
      EditorView.blockWrappers.of((view) => view.plugin(plugin)?.tableBoxes ?? RangeSet.empty),
      EditorView.atomicRanges.of((view) => view.plugin(plugin)?.tablePrefixes ?? Decoration.none),
    ],
  },
);
