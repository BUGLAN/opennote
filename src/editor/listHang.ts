import type { Range } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { listHangs, type PrefixPart } from "./listPrefix";
import { livePreviewField, prefixView } from "./livePreview";
import { BulletWidget, CheckboxWidget } from "./widgets";

const tabCell = Decoration.mark({ class: "md-li-tab" });

/**
 * 把列表行的标记量成宽度，写进该行的 `--li-gutter`（文字左缘）与 `--li-lead`（首行悬出多少）。
 *
 * 标记画什么由 `listPrefix.ts` 按语法树给出，这里只管量，而且只管视口里的行：用真实的 widget 与正文字体
 * 排进一个看不见的容器，得到的就是正文里的宽度。结果按「画的内容」缓存，只有没见过的标记才量；
 * 单位用 em，标题行也成立。
 *
 * 什么时候要重量：容器里常驻一段样字，它的宽度变了就是字体变了（换字体、改字号、字体刚加载完、
 * 编辑器从隐藏变可见）。`ResizeObserver` 在布局之后、绘制之前回调，不会先画出错位的一帧。
 */
export const listHang = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet = Decoration.none;
    private readonly probe = document.createElement("div");
    private readonly rows = document.createElement("div");
    private readonly widths = new Map<string, number>();
    private measurable = false;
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
      this.measure(lines.flatMap(({ column, lead }) => [column, lead]));
      const ranges: Range<Decoration>[] = [];
      for (const line of lines) {
        const lead = this.width(line.lead);
        // 行首画出来的内容比这一列还宽时，这一列跟着右移，不让行首伸到正文栏外面。
        const gutter = Math.max(this.width(line.column), lead);
        const style = `--li-gutter:${gutter.toFixed(4)}em;--li-lead:${lead.toFixed(4)}em`;
        ranges.push(Decoration.line({ attributes: { style } }).range(line.from));
        // 制表位从行的内容左缘起算，而首行向左悬出：不单独包成一格，制表符的宽度就会随悬出量变。
        const text = state.sliceDoc(line.from, line.contentFrom);
        for (let at = text.indexOf("\t"); at >= 0; at = text.indexOf("\t", at + 1)) {
          ranges.push(tabCell.range(line.from + at, line.from + at + 1));
        }
      }
      this.decorations = Decoration.set(ranges);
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
        row.append(...parts.map((part) => this.draw(part)));
        missing.set(key, row);
      }
      if (!missing.size) return;
      this.probe.style.tabSize = String(this.view.state.tabSize);
      this.rows.replaceChildren(...missing.values());
      const em = parseFloat(getComputedStyle(this.rows).fontSize);
      for (const [key, row] of missing) this.widths.set(key, row.getBoundingClientRect().width / em);
      this.rows.replaceChildren();
    }

    private draw(part: PrefixPart): HTMLElement {
      if (part.kind === "bullet") return new BulletWidget(part.depth).toDOM();
      if (part.kind === "task") return new CheckboxWidget(false).toDOM(this.view);
      const span = document.createElement("span");
      if (part.kind === "tab") span.className = "md-li-tab";
      span.textContent = part.kind === "tab" ? "\t" : part.text;
      return span;
    }
  },
  { decorations: (plugin) => plugin.decorations },
);
