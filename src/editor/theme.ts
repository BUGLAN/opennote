import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import type { Extension } from "@codemirror/state";

/**
 * Structural editor styling (things CodeMirror itself must own). The document's
 * visual language — headings, quotes, code blocks, widgets — lives in
 * `src/styles/editor.css`, which is written against the same CSS variables.
 */
const baseTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "transparent",
    color: "var(--ink)",
    fontSize: "var(--doc-fs)",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily: "var(--font-doc)",
    lineHeight: "var(--doc-lh)",
    overflowY: "auto",
    overflowX: "hidden",
    overscrollBehavior: "contain",
  },
  ".cm-content": {
    // 用户拖过正文宽度后走 --measure-override；没拖过就还是栏宽预设（--measure）。
    maxWidth: "var(--measure-override, var(--measure))",
    width: "100%",
    margin: "0 auto",
    padding: "56px 10px 45vh",
    caretColor: "var(--accent)",
    flexGrow: "0",
    flexShrink: "0",
    position: "relative",
  },
  ".cm-line": {
    padding: "0",
  },
  // 偏移量由 `caret.ts` 按当前字体现量后写进 `--caret-shift`。
  ".cm-cursor, .cm-dropCursor": {
    borderLeft: "2px solid var(--accent)",
    borderRadius: "1px",
    transform: "translateY(var(--caret-shift))",
  },
  /*
   * 选区底色见 `src/styles/editor.css` 的 `.cm-selectionLayer .cm-selectionBackground`：
   * CM 的 baseTheme 用一条**比这里更专一**的选择器画它自己的固定色（浅 `#d7d4f0` / 深 `#233`），
   * 而 `EditorView.theme()` 里既写不出 `&light`/`&dark`（会抛 `RangeError: Unsupported selector`），
   * 特异度也压不过它 —— 所以那条规则写在 CSS 里。
   * 这两条保留：编辑器**失焦**时用的是原生 `::selection`。
   */
  ".cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "var(--sel)",
  },
  ".cm-activeLine": { backgroundColor: "transparent" },
  ".cm-activeLineGutter": { backgroundColor: "transparent" },
  ".cm-gutters": {
    backgroundColor: "transparent",
    border: "none",
    color: "var(--ink-3)",
    fontFamily: "var(--font-mono)",
    fontSize: "11px",
  },
  ".cm-selectionMatch": { backgroundColor: "var(--accent-soft)" },
  ".cm-searchMatch": {
    backgroundColor: "var(--mark)",
    outline: "1px solid var(--accent-line)",
    borderRadius: "2px",
  },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "var(--accent-soft)" },
  ".cm-panels": {
    backgroundColor: "var(--paper-2)",
    color: "var(--ink)",
    borderColor: "var(--rule)",
    fontFamily: "var(--font-ui)",
    fontSize: "13px",
    zIndex: "30",
  },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--rule)" },
  ".cm-panel input, .cm-panel button": {
    fontFamily: "var(--font-ui)",
    background: "var(--paper-2)",
    color: "var(--ink)",
    border: "1px solid var(--rule-strong)",
    borderRadius: "4px",
  },
  ".cm-tooltip": {
    border: "1px solid var(--rule-strong)",
    borderRadius: "var(--radius)",
    backgroundColor: "var(--paper-2)",
    color: "var(--ink)",
    boxShadow: "var(--shadow-2)",
    overflow: "hidden",
    fontFamily: "var(--font-ui)",
    fontSize: "13px",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": {
    fontFamily: "var(--font-ui)",
    maxHeight: "16em",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": {
    padding: "3px 8px",
    lineHeight: "1.5",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--accent-soft)",
    color: "var(--ink)",
  },
  ".cm-completionLabel": { fontFamily: "inherit" },
  ".cm-completionMatchedText": {
    textDecoration: "none",
    color: "var(--accent)",
    fontWeight: "600",
  },
  ".cm-completionDetail": {
    fontStyle: "normal",
    color: "var(--ink-3)",
    marginLeft: "8px",
    fontSize: "0.9em",
  },
  ".cm-tooltip.cm-completionInfo": {
    padding: "6px 10px",
    maxWidth: "260px",
    color: "var(--ink-2)",
  },
  ".cm-placeholder": { color: "var(--ink-3)" },
});

/** Palette for fenced code, expressed through the shared token classes. */
export const codeHighlight = HighlightStyle.define(
  [
    { tag: t.keyword, class: "tok-keyword" },
    { tag: [t.controlKeyword, t.moduleKeyword, t.operatorKeyword], class: "tok-keyword" },
    { tag: [t.string, t.special(t.string), t.regexp], class: "tok-string" },
    { tag: [t.number, t.bool, t.null, t.atom], class: "tok-number" },
    { tag: [t.lineComment, t.blockComment, t.docComment], class: "tok-comment" },
    { tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName], class: "tok-func" },
    { tag: [t.typeName, t.className, t.namespace, t.definition(t.typeName)], class: "tok-type" },
    { tag: [t.propertyName, t.attributeName], class: "tok-var" },
    { tag: [t.operator, t.punctuation, t.separator, t.bracket, t.derefOperator], class: "tok-punct" },
    { tag: [t.variableName, t.definition(t.variableName)], class: "tok-var" },
    { tag: t.invalid, class: "tok-keyword" },
    { tag: t.meta, class: "tok-comment" },
    { tag: [t.link, t.url], class: "tok-string" },
    { tag: t.heading, fontWeight: "600" },
    { tag: t.strong, fontWeight: "650" },
    { tag: t.emphasis, fontStyle: "italic" },
    { tag: t.strikethrough, textDecoration: "line-through" },
    { tag: t.monospace, fontFamily: "var(--font-mono)" },
    { tag: t.quote, color: "inherit" },
    { tag: t.contentSeparator, color: "var(--ink-3)" },
    { tag: t.processingInstruction, color: "var(--ink-3)" },
  ],
);

/** Empty-document hint, drawn with CSS so it never touches the document. */
const emptyHint = EditorView.contentAttributes.of({ "data-placeholder": "开始写下这一刻…" });

export function editorTheme(): Extension {
  return [baseTheme, syntaxHighlighting(codeHighlight), emptyHint];
}

export const placeholderText = "开始写下这一刻…";
