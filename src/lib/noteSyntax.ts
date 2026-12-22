import type MarkdownIt from "markdown-it";
import type { StateCore, StateInline } from "markdown-it";

type Md = InstanceType<typeof MarkdownIt>;

/**
 * `[[双链]]` / `[[目标|别名]]` / `[[目标#标题]]` 渲染成带 `data-wiki` 的链接，点击由宿主接住。
 * 规则放在 `link` 之前，免得 `[[a]]` 被当成 `[` + 链接文本。
 */
function wikiLinks(md: Md, className: string): void {
  md.inline.ruler.before("link", "wikilink", (state: StateInline, silent: boolean) => {
    const start = state.pos;
    const src = state.src;
    if (src.charCodeAt(start) !== 0x5b /* [ */ || src.charCodeAt(start + 1) !== 0x5b) return false;
    const end = src.indexOf("]]", start + 2);
    if (end < 0) return false;
    const inner = src.slice(start + 2, end);
    if (inner.trim() === "" || /[[\]\n]/.test(inner)) return false;
    if (!silent) {
      const bar = inner.indexOf("|");
      const target = (bar >= 0 ? inner.slice(0, bar) : inner).trim();
      const alias = bar >= 0 ? inner.slice(bar + 1).trim() : "";
      // 打开的是那篇笔记；`#标题` 部分只影响显示（与 Obsidian 一样，别名优先）。
      const note = target.split("#")[0].trim() || target;
      const open = state.push("link_open", "a", 1);
      open.attrSet("href", "#");
      open.attrSet("data-wiki", note);
      open.attrSet("class", className);
      const text = state.push("text", "", 0);
      text.content = alias || target;
      state.push("link_close", "a", -1);
    }
    state.pos = end + 2;
    return true;
  });
}

/** `==高亮==`：同一行内成对，内容不能全是空白。 */
function highlight(state: StateInline, silent: boolean): boolean {
  const { src, pos, posMax } = state;
  if (!src.startsWith("==", pos)) return false;
  const close = src.indexOf("==", pos + 2);
  if (close < 0 || close + 2 > posMax) return false;
  const label = src.slice(pos + 2, close);
  if (!label.trim() || label.includes("\n")) return false;
  if (!silent) {
    state.push("mark_open", "mark", 1);
    state.pos = pos + 2;
    state.posMax = close;
    state.md.inline.tokenize(state);
    state.posMax = posMax;
    state.push("mark_close", "mark", -1);
  }
  state.pos = close + 2;
  return true;
}

/** 列表项开头的 `[ ]` / `[x]` 换成勾选框；只含一张图片的段落居中，与编辑器一致。 */
function decorateBlocks(state: StateCore): void {
  const { tokens } = state;
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== "inline" || tokens[i - 1].type !== "paragraph_open") continue;
    const children = token.children ?? [];
    if (children.length === 1 && children[0].type === "image") tokens[i - 1].attrJoin("class", "md-media-line");

    const first = children[0];
    const task = first?.type === "text" ? /^\[([ xX])\][ \t]+/.exec(first.content) : null;
    if (!task || tokens[i - 2]?.type !== "list_item_open") continue;
    tokens[i - 2].attrJoin("class", "task-list-item");
    first.content = first.content.slice(task[0].length);
    const box = new state.Token("task_checkbox", "input", 0);
    box.attrs = [["type", "checkbox"], ["class", "task-checkbox"], ["disabled", ""]];
    if (task[1] !== " ") box.attrSet("checked", "");
    children.unshift(box);
  }
}

/** 编辑器认、标准 Markdown 不认的写法：双链、高亮、任务列表。阅读视图与画布卡片共用。 */
export function noteSyntax(md: Md, wikiClassName: string): void {
  wikiLinks(md, wikiClassName);
  md.inline.ruler.before("emphasis", "highlight", highlight);
  md.core.ruler.push("note_blocks", decorateBlocks);
}
