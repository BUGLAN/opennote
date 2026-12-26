/** 每次按键都跑的全文扫描换成了快路径：用随机文本和原来的正则写法对拍，结果必须一字不差。 */
import { describe, expect, it } from "vitest";
import { extractHeadings, type Heading } from "./outline";
import { cleanInline, deriveTags, normalizeEol } from "./utils";

const PIECES = ["#", "##", " ", "\n", "\n", "\t", "```", "~~~", "`", "标签", "a", "b-1", "/", "_", "(", "（", "[", "【", ">", "，", "😀", "\u3000", "\u00a0", "\r", "123", "# 标题", "## **粗** 题", "\n```js\n", "\n```\n", "http://x.test/#frag", "#工作/周报"];

function samples(count: number): string[] {
  let seed = 7;
  const random = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  return Array.from({ length: count }, () => Array.from({ length: 1 + Math.floor(random() * 60) }, () => PIECES[Math.floor(random() * PIECES.length)]).join(""));
}

function headingsByRegex(markdown: string): Heading[] {
  const headings: Heading[] = [];
  let fenced: string | null = null;
  let pos = 0;
  markdown.split("\n").forEach((raw, index) => {
    const fence = /^\s{0,3}(```+|~~~+)/.exec(raw);
    if (fence) {
      if (fenced === null) fenced = fence[1][0];
      else if (fenced === fence[1][0]) fenced = null;
    } else if (fenced === null) {
      const match = /^(#{1,6})[ \t]+(.*)$/.exec(raw);
      const text = match ? cleanInline(match[2]) : "";
      if (match && text) headings.push({ level: match[1].length, text, line: index + 1, pos });
    }
    pos += raw.length + 1;
  });
  return headings;
}

function tagsByRegex(md: string): string[] {
  const tags = new Set<string>();
  const scan = md.replace(/^([ \t]*)(```|~~~)[\s\S]*?^\1?\2[^\n]*$/gm, "");
  for (const match of scan.matchAll(/(^|[\s(（[【>])#([\p{L}\p{N}][\p{L}\p{N}_\-/]{0,31})/gu)) {
    const tag = match[2].trim();
    if (!/^\d+$/.test(tag)) tags.add(tag.slice(0, 32));
  }
  return [...tags].sort((a, b) => a.localeCompare(b, "zh-Hans-CN"));
}

describe("每键全文扫描的快路径", () => {
  it("标题、标签、换行归一与原来的正则结果一致", () => {
    for (const text of samples(5000)) {
      expect(extractHeadings(text)).toEqual(headingsByRegex(text));
      expect(deriveTags(text)).toEqual(tagsByRegex(text));
      expect(normalizeEol(text)).toBe(text.replace(/\r\n?/g, "\n"));
    }
  });
});
