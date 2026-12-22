import type { MouseEvent } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setBridge } from "../editor/bridge";
import { openRenderedLink } from "./renderedLinks";

const calls = { openWikiLink: vi.fn(), openExternal: vi.fn(), openLocalLink: vi.fn() };
const restore = setBridge(calls);

function click(href: string | null, wiki?: string): boolean {
  const anchor = href === null ? null : { dataset: { wiki }, getAttribute: () => href };
  const preventDefault = vi.fn();
  openRenderedLink({ target: { closest: () => anchor }, preventDefault } as unknown as MouseEvent<HTMLElement>, "工作/周报.md");
  return preventDefault.mock.calls.length > 0;
}

afterEach(() => vi.clearAllMocks());

describe("点渲染后的链接不让应用跳走", () => {
  it("外链交给系统浏览器，相对路径按笔记目录解析，双链开笔记", () => {
    expect(click("https://example.com/")).toBe(true);
    expect(calls.openExternal).toHaveBeenCalledWith("https://example.com/");
    expect(click("%E8%AE%A1%E5%88%92.md")).toBe(true);
    expect(calls.openLocalLink).toHaveBeenCalledWith("工作/计划.md");
    expect(click("#", "周报")).toBe(true);
    expect(calls.openWikiLink).toHaveBeenCalledWith("周报");
  });

  it("页内锚点只拦住跳转；点在链接外面不处理", () => {
    expect(click("#标题")).toBe(true);
    expect(click(null)).toBe(false);
    for (const call of Object.values(calls)) expect(call).not.toHaveBeenCalled();
    restore();
  });
});
