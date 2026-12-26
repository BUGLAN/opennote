/**
 * 状态栏字数：不在按键路径上算，停笔后算一次；没算完的那一次不会落到别的笔记上。
 *
 * 用真实的库层驱动：`screen()` 按 App 的取法把「活跃笔记」交给字数跟踪器
 * （`library.notes[activeId] ?? library.trash[activeId]`），store 每变一次就交一次。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRecord } from "../data/workspaces";
import { createHarness, settle } from "../data/libraryTestHarness";

const harness = createHarness();
const { backends, records } = harness;

vi.mock("../data/workspaces", () => ({
  activeWorkspaceRecord: () => null,
  resolveBackend: async (record: WorkspaceRecord) => backends.get(record.id),
  setActiveWorkspace: () => undefined,
}));

vi.mock("../lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/utils")>();
  return { ...actual, countText: vi.fn(actual.countText) };
});

import {
  applyExternalPaths,
  closeTab,
  closeWorkspace,
  getLibrary,
  libraryStore,
  openNote,
  openWorkspace,
  renameNote,
  trashNote,
  updateNoteContent,
} from "../data/library";
import { getUi, patchUi, uiStore } from "../data/ui";
import { countText } from "../lib/utils";
import { countNote, createNoteCountsTracker, NOTE_COUNTS_DELAY, type NoteCounts } from "./noteCounts";

const counted = vi.mocked(countText);
let cleanups: (() => void)[] = [];

/** 一条开着的状态栏：`counts()` 是此刻显示的读数，`seen` 是之后换过的每一个值。 */
function screen() {
  const tracker = createNoteCountsTracker();
  const seen: NoteCounts[] = [];
  const render = (): void => {
    const library = getLibrary();
    const id = getUi().activeId;
    tracker.show(library.workspace?.id ?? null, id ? library.notes[id] ?? library.trash[id] ?? null : null);
  };
  cleanups.push(
    libraryStore.subscribe(render),
    uiStore.subscribe(render),
    () => tracker.dispose(),
  );
  render();
  cleanups.push(tracker.store.subscribe(() => seen.push(tracker.store.get())));
  return { counts: () => tracker.store.get(), seen, tracker };
}

const words = (n: number): string => Array.from({ length: n }, () => "字").join("");
const expected = (text: string): NoteCounts => {
  const { chars, words: total, minutes } = countText(text);
  return { chars, words: total, minutes };
};

async function openNotebook(id: string, files: Record<string, string>) {
  const backend = harness.scenario(id, (b) => {
    for (const [path, text] of Object.entries(files)) b.seed(path, text);
  });
  await openWorkspace(records.get(id)!, { silent: true });
  return backend;
}

beforeEach(async () => {
  harness.reset();
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  patchUi({ autoSave: "afterDelay", autoSaveDelay: 5000, snapshots: false });
  await closeWorkspace();
  counted.mockClear();
});

afterEach(async () => {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
  await closeWorkspace();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("停笔后再算", () => {
  it("连续打字期间一次都不统计，标签即时更新；停笔后只算一次，数值与全文统计一致", async () => {
    await openNotebook("A", { "a.md": "开头" });
    openNote("a.md");
    const bar = screen();
    expect(bar.counts()).toEqual(expected("开头"));
    counted.mockClear();

    let text = "开头";
    for (const key of " #标签 hello **world** 你好") {
      text += key;
      updateNoteContent("a.md", text);
      vi.advanceTimersByTime(150);
    }
    expect(counted).not.toHaveBeenCalled();
    expect(getLibrary().notes["a.md"]?.tags).toEqual(["标签"]);
    expect(bar.counts().words).toBe(2);

    vi.advanceTimersByTime(NOTE_COUNTS_DELAY);
    expect(counted).toHaveBeenCalledTimes(1);
    expect(bar.counts()).toEqual(expected(text));
    expect(bar.seen).toHaveLength(1);
  });

  it("算字数不动笔记对象、不通知库、不标脏、不写盘", async () => {
    const backend = await openNotebook("A", { "a.md": "开头" });
    openNote("a.md");
    const bar = screen();
    updateNoteContent("a.md", "开头又写了几个字");
    const before = getLibrary();
    const notified = vi.fn();
    cleanups.push(libraryStore.subscribe(notified));
    const calls = backend.calls.length;

    vi.advanceTimersByTime(NOTE_COUNTS_DELAY);
    await settle();
    expect(bar.counts().words).toBe(8);
    expect(getLibrary()).toBe(before);
    expect(notified).not.toHaveBeenCalled();
    expect(backend.calls).toHaveLength(calls);
  });

  it("外部改动被采纳后，字数跟到磁盘那一版", async () => {
    const backend = await openNotebook("A", { "a.md": "旧的" });
    openNote("a.md");
    const bar = screen();
    backend.seed("a.md", `外部${words(700)}`);
    await applyExternalPaths(["a.md"]);
    vi.advanceTimersByTime(NOTE_COUNTS_DELAY);
    expect(bar.counts()).toEqual({ chars: 702, words: 702, minutes: 2 });
  });
});

describe("没算完时换了笔记", () => {
  it("切到另一篇：立即显示那一篇的字数，之后也不被上一篇覆盖；切回来是改过的字数", async () => {
    await openNotebook("A", { "a.md": "一", "b.md": "二二" });
    openNote("a.md");
    const bar = screen();
    updateNoteContent("a.md", words(10));
    openNote("b.md");
    expect(bar.counts().words).toBe(2);
    vi.advanceTimersByTime(NOTE_COUNTS_DELAY * 2);
    expect(bar.counts().words).toBe(2);
    expect(bar.seen.map((item) => item.words)).toEqual([2]);

    openNote("a.md");
    expect(bar.counts().words).toBe(10);
  });

  it("关闭笔记：归零，之后不再冒出来", async () => {
    await openNotebook("A", { "a.md": "一" });
    openNote("a.md");
    const bar = screen();
    updateNoteContent("a.md", words(10));
    closeTab("a.md");
    expect(bar.counts()).toEqual({ chars: 0, words: 0, minutes: 0 });
    vi.advanceTimersByTime(NOTE_COUNTS_DELAY * 2);
    expect(bar.counts().words).toBe(0);
  });

  it("换到另一个笔记本里同名的笔记：显示新笔记本那一篇", async () => {
    await openNotebook("A", { "a.md": "一" });
    openNote("a.md");
    const bar = screen();
    updateNoteContent("a.md", words(10));
    await openNotebook("B", { "a.md": "三三三" });
    openNote("a.md");
    expect(bar.counts().words).toBe(3);
    vi.advanceTimersByTime(NOTE_COUNTS_DELAY * 2);
    expect(bar.counts().words).toBe(3);
  });

  it("同一条路径换了笔记本、中间没有空档：同样立即换数，旧的那次作废", async () => {
    await openNotebook("A", { "a.md": "一" });
    const tracker = createNoteCountsTracker();
    cleanups.push(() => tracker.dispose());
    const note = getLibrary().notes["a.md"]!;
    tracker.show("A", note);
    tracker.show("A", { ...note, content: words(10) });
    tracker.show("B", { ...note, content: words(3) });
    expect(tracker.store.get().words).toBe(3);
    vi.advanceTimersByTime(NOTE_COUNTS_DELAY * 2);
    expect(tracker.store.get().words).toBe(3);
  });

  it("改名、移入回收站：字数跟着这一篇走，不留在旧数上", async () => {
    await openNotebook("A", { "a.md": "一", "b.md": "二二" });
    openNote("a.md");
    const bar = screen();
    updateNoteContent("a.md", words(10));
    await renameNote("a.md", "改名后");
    expect(getUi().activeId).toBe("改名后.md");
    expect(bar.counts().words).toBe(10);

    updateNoteContent("改名后.md", words(20));
    await trashNote("改名后.md");
    vi.advanceTimersByTime(NOTE_COUNTS_DELAY * 2);
    // 移入回收站会关掉标签：显示的是此刻活跃的那篇（没有就是 0），不是没算完的 20。
    expect(getUi().activeId).toBeNull();
    expect(bar.counts().words).toBe(0);
    const trashed = Object.keys(getLibrary().trash)[0]!;
    openNote(trashed);
    expect(bar.counts().words).toBe(20);
  });

  it("状态栏卸载后不再计算", async () => {
    await openNotebook("A", { "a.md": "一" });
    openNote("a.md");
    const bar = screen();
    counted.mockClear();
    updateNoteContent("a.md", words(10));
    bar.tracker.dispose();
    vi.advanceTimersByTime(NOTE_COUNTS_DELAY * 2);
    expect(counted).not.toHaveBeenCalled();
  });
});

describe("countNote 的口径", () => {
  it("画布与 HTML 页面：字数 0，字符数是文件原文长度；空笔记也写「约 1 分钟」", () => {
    const canvas = '{\r\n  "nodes": [],\r\n  "edges": []\r\n}\r\n';
    expect(countNote({ kind: "canvas", content: canvas })).toEqual({ chars: canvas.length, words: 0, minutes: 1 });
    expect(countNote({ kind: "html", content: "<p>你好</p>" })).toEqual({ chars: 9, words: 0, minutes: 1 });
    expect(countNote({ content: "" })).toEqual({ chars: 0, words: 0, minutes: 1 });
  });
});
