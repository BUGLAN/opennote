/**
 * 笔记参与全文搜索的那份纯文本，以及它的缓存与预热。
 *
 * 缓存的键是**笔记对象本身**，不是路径：正文一改，`library.ts` 就换一个新的笔记对象，
 * 旧文本自然查不到、也随旧对象一起被回收 —— 所以没有「失效」这一步，换笔记本同理。
 * 也不设篇数上限：以前只留 400 篇，笔记一多，每次全库扫描都把缓存冲光，
 * 每按一个键都要把全部笔记重新去一遍 Markdown 标记。
 */

import { canvasPlainText } from "../canvas/search";
// HTML 页面的纯文本：只取文字，不让内联的 base64 / 脚本污染检索。
import { htmlPlainText } from "../html/bundle";
import { splitFrontMatter, stripMarkdown } from "../lib/utils";
import { noteKind, type Note } from "./types";

const cache = new WeakMap<Note, string>();

/**
 * 一条笔记参与搜索的正文（未转小写）：HTML 页面认文字不认标记，画布取卡片里的
 * 文字（JSON 语法本身不进索引），其余按 Markdown 去标记。片段也从这里截。
 */
export function searchableText(note: Note): string {
  const kind = noteKind(note);
  if (kind === "html") return htmlPlainText(note.content);
  if (kind === "canvas") return canvasPlainText(note.content);
  return stripMarkdown(note.content);
}

/** 同上，转成小写并缓存：匹配时用这一份。 */
export function searchTextOf(note: Note): string {
  const cached = cache.get(note);
  if (cached !== undefined) return cached;
  const text = searchableText(note).toLowerCase();
  cache.set(note, text);
  return text;
}

const snippetCache = new WeakMap<Note, string>();

/** 截摘要用的正文：保留大小写、空白压成一格。同样按笔记对象缓存，正文每敲一键都要重出整列摘要。 */
export function snippetTextOf(note: Note): string {
  const cached = snippetCache.get(note);
  if (cached !== undefined) return cached;
  const source = noteKind(note) === "note" ? stripMarkdown(splitFrontMatter(note.content).body) : searchableText(note);
  const text = source.replace(/\s+/g, " ").trim();
  snippetCache.set(note, text);
  return text;
}

/** Safari 没有 `requestIdleCallback`：退到定时器，每片自己限时。 */
const FALLBACK_SLICE_MS = 8;

/** `run` 收到「这一片还能不能继续」；返回取消函数。 */
function whenIdle(run: (hasTime: () => boolean) => void): () => void {
  if (typeof requestIdleCallback === "function") {
    const handle = requestIdleCallback((deadline) => run(() => deadline.timeRemaining() > 0));
    return () => cancelIdleCallback(handle);
  }
  const timer = setTimeout(() => {
    const end = performance.now() + FALLBACK_SLICE_MS;
    run(() => performance.now() < end);
  }, 0);
  return () => clearTimeout(timer);
}

let cancelSlice: (() => void) | null = null;

/**
 * 趁空闲把这些笔记的搜索文本分片算好，第一次搜索就不用现算整个笔记本。
 * 同一时刻只有一轮：再次调用会顶掉上一轮，已经算好的直接跳过。
 */
export function warmSearchText(notes: readonly Note[]): void {
  stopWarmingSearchText();
  let next = 0;
  const slice = (hasTime: () => boolean): void => {
    cancelSlice = null;
    while (next < notes.length && hasTime()) searchTextOf(notes[next++]);
    if (next < notes.length) cancelSlice = whenIdle(slice);
  };
  if (notes.length) cancelSlice = whenIdle(slice);
}

/** 换笔记本 / 关笔记本时停掉，不替一个已经离开的笔记本干活。 */
export function stopWarmingSearchText(): void {
  cancelSlice?.();
  cancelSlice = null;
}
