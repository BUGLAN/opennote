import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { anchorShift, listHeight, mountedRows, rangeAt, ROW_GAP, ROW_HEIGHT, ROW_PITCH } from "./virtualRows";

const keys = (text: string): { key: string }[] => [...text].map((key) => ({ key }));

describe("rangeAt", () => {
  it("盖住可视区，上下留缓冲，不越界", () => {
    for (const offset of [-300, 0, 5, 1000, 70_013, 146_000]) {
      const { start, end } = rangeAt(offset, 800, 5255);
      const first = Math.max(0, Math.floor(offset / ROW_PITCH));
      const last = Math.min(5255, Math.ceil((offset + 800) / ROW_PITCH));
      expect(start).toBeLessThanOrEqual(Math.max(0, first - 12));
      expect(end).toBeGreaterThanOrEqual(Math.min(5255, last + 12));
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeLessThanOrEqual(5255);
      expect(end - start).toBeLessThanOrEqual(80);
    }
  });

  it("滚过一两行不换范围", () => {
    expect(rangeAt(36 * ROW_PITCH, 800, 5255)).toEqual(rangeAt(38 * ROW_PITCH, 800, 5255));
  });

  it("列表整个滚出去、或者还没量到高度时也成立", () => {
    expect(rangeAt(9999, 800, 10)).toEqual({ start: 8, end: 10 });
    expect(rangeAt(0, 0, 3)).toEqual({ start: 0, end: 3 });
    expect(rangeAt(0, 800, 0)).toEqual({ start: 0, end: 0 });
  });
});

describe("mountedRows", () => {
  it("范围之外还留着首尾、焦点行和它的邻居、正在拖的行", () => {
    expect(mountedRows({ start: 10, end: 13 }, 100, 50, 70)).toEqual([0, 10, 11, 12, 49, 50, 51, 70, 99]);
  });

  it("没有焦点和拖拽时只多首尾；行号不重复、不越界", () => {
    expect(mountedRows({ start: 0, end: 40 }, 3, -1, -1)).toEqual([0, 1, 2]);
    expect(mountedRows({ start: 0, end: 40 }, 2, 1, 0)).toEqual([0, 1]);
    expect(mountedRows({ start: 0, end: 40 }, 0, -1, -1)).toEqual([]);
  });
});

describe("anchorShift", () => {
  it("可视区上面多出 / 少掉行：滚同样多，眼前不动", () => {
    expect(anchorShift(keys("abcdef"), keys("xyabcdef"), { start: 3, end: 5 }, null)).toBe(2);
    expect(anchorShift(keys("abcdef"), keys("bcdef"), { start: 3, end: 5 }, null)).toBe(-1);
  });

  it("收起可视区里的文件夹：它自己还在原处，不滚", () => {
    expect(anchorShift(keys("abcdefgh"), keys("abcgh"), { start: 2, end: 8 }, null)).toBe(0);
  });

  it("第一行没了就看下一行；正在写的笔记自己往上挪，不当锚点", () => {
    expect(anchorShift(keys("abcdef"), keys("xabdef"), { start: 2, end: 6 }, null)).toBe(0);
    expect(anchorShift(keys("abcdef"), keys("dabcef"), { start: 3, end: 6 }, "d")).toBe(0);
    expect(anchorShift(keys("abc"), keys("xyz"), { start: 0, end: 3 }, null)).toBe(0);
  });
});

it("行高和样式表是同一个数", () => {
  const css = readFileSync(new URL("../styles/app.css", import.meta.url), "utf8");
  expect(/\.tree__slot \{[^}]*height: (\d+)px/.exec(css)?.[1]).toBe(String(ROW_HEIGHT));
  expect(/\n\.tree__row \{[^}]*min-height: (\d+)px/.exec(css)?.[1]).toBe(String(ROW_HEIGHT));
  expect(/\n\.tree \{[^}]*gap: (\d+)px/.exec(css)?.[1]).toBe(String(ROW_GAP));
  expect(listHeight(3)).toBe(3 * ROW_HEIGHT + 2 * ROW_GAP);
});
