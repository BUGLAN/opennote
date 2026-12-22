import type { MouseEvent } from "react";
import { bridge } from "../editor/bridge";
import { classifyLink } from "../editor/media";

/**
 * 渲染好的 Markdown（阅读视图、收件箱预览）里点链接：双链开笔记，外链交给系统浏览器，
 * 相对路径按 `notePath` 所在目录解析。不接住的话，浏览器会让整个应用跳走。
 */
export function openRenderedLink(event: MouseEvent<HTMLElement>, notePath: string): void {
  const anchor = (event.target as HTMLElement).closest("a");
  if (!anchor) return;
  event.preventDefault();
  if (anchor.dataset.wiki) {
    bridge.openWikiLink(anchor.dataset.wiki);
    return;
  }
  const target = classifyLink(anchor.getAttribute("href") ?? "", notePath);
  if (target?.kind === "external") bridge.openExternal(target.url);
  else if (target) bridge.openLocalLink(target.path);
}
