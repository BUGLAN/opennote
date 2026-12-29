import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** 数「真正去算了几次」：缓存和预热只有从这里看得出来。 */
const strip = vi.hoisted(() => vi.fn());
vi.mock("../lib/utils", async (load) => {
  const real = await load<typeof import("../lib/utils")>();
  return { ...real, stripMarkdown: (md: string) => (strip(md), real.stripMarkdown(md)) };
});

import { searchTextOf, snippetTextOf, stopWarmingSearchText, warmSearchText } from "./searchText";
import type { Note } from "./types";

const note = (id: string, content: string): Note => ({
  id,
  folderId: null,
  kind: "note",
  title: id,
  content,
  createdAt: 0,
  updatedAt: 0,
  openedAt: 0,
  starred: false,
  tags: [],
  trashed: false,
  trashedAt: null,
});
const notes = (count: number): Note[] => Array.from({ length: count }, (_, index) => note(`${index}.md`, `# 正文 ${index}`));

/** 手动推进的空闲回调：每片给 `slots` 次「还有时间」。 */
let queued: Map<number, IdleRequestCallback>;
let slots: number;
const runIdle = (): boolean => {
  const first = queued.entries().next();
  if (first.done) return false;
  const [handle, callback] = first.value;
  queued.delete(handle);
  let left = slots;
  callback({ didTimeout: false, timeRemaining: () => (left-- > 0 ? 10 : 0) });
  return true;
};

beforeEach(() => {
  strip.mockClear();
  queued = new Map();
  slots = 2;
  let handle = 0;
  vi.stubGlobal("requestIdleCallback", (callback: IdleRequestCallback) => {
    queued.set(++handle, callback);
    return handle;
  });
  vi.stubGlobal("cancelIdleCallback", (id: number) => queued.delete(id));
});

afterEach(() => {
  stopWarmingSearchText();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("searchTextOf", () => {
  it("同一个笔记对象只算一次；篇数再多也不挤掉前面的", () => {
    const all = notes(1000);
    for (const item of all) searchTextOf(item);
    expect(strip).toHaveBeenCalledTimes(1000);
    for (const item of all) searchTextOf(item);
    expect(strip).toHaveBeenCalledTimes(1000);
  });

  it("换了笔记对象就重新算", () => {
    const before = note("a.md", "Old");
    expect(searchTextOf(before)).toBe("old");
    expect(searchTextOf({ ...before, content: "New" })).toBe("new");
  });
});

describe("snippetTextOf", () => {
  it("保留大小写、去掉 front matter、空白压成一格", () => {
    expect(snippetTextOf(note("a.md", "---\ntags: [x]\n---\n# Title\n\n**Bold**  text"))).toBe("Title Bold text");
  });

  it("只有改过的那篇重新算", () => {
    const all = notes(60);
    for (const item of all) snippetTextOf(item);
    strip.mockClear();
    const edited = { ...all[3], content: "New" };
    expect(all.map((item) => snippetTextOf(item === all[3] ? edited : item))[3]).toBe("New");
    expect(strip).toHaveBeenCalledTimes(1);
  });
});

describe("warmSearchText", () => {
  it("分片做完，做完后搜索不再现算", () => {
    const all = notes(5);
    warmSearchText(all);
    expect(strip).not.toHaveBeenCalled();
    runIdle();
    expect(strip).toHaveBeenCalledTimes(2);
    while (runIdle());
    expect(strip).toHaveBeenCalledTimes(5);
    for (const item of all) searchTextOf(item);
    expect(strip).toHaveBeenCalledTimes(5);
  });

  it("中途停掉就不再往下做", () => {
    warmSearchText(notes(5));
    runIdle();
    stopWarmingSearchText();
    expect(runIdle()).toBe(false);
    expect(strip).toHaveBeenCalledTimes(2);
  });

  it("再次调用顶掉上一轮，已经算好的跳过", () => {
    const all = notes(5);
    warmSearchText(all);
    runIdle();
    warmSearchText(all);
    expect(queued.size).toBe(1);
    while (runIdle());
    expect(strip).toHaveBeenCalledTimes(5);
  });

  it("没有 requestIdleCallback 时用定时器做完", async () => {
    vi.stubGlobal("requestIdleCallback", undefined);
    vi.useFakeTimers();
    warmSearchText(notes(5));
    await vi.runAllTimersAsync();
    expect(strip).toHaveBeenCalledTimes(5);
  });
});
