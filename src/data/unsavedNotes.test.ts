import { beforeEach, expect, it, vi } from "vitest";
import { readUnsavedNotes, stashUnsavedNote } from "./unsavedNotes";

const storage = new Map<string, string>();
vi.stubGlobal("localStorage", {
  get length() {
    return storage.size;
  },
  key: (index: number) => [...storage.keys()][index] ?? null,
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
});
beforeEach(() => storage.clear());

it.each([
  ["中间改了几个字", "开头中间结尾", "开头改过的中间结尾"],
  ["重复的字", "啊啊啊", "啊啊啊啊"],
  ["删掉一段", "一二三一二三", "一二三"],
  ["清空", "全部", ""],
  ["从空的写起", "", "全部"],
  ["没有相同的地方", "abc", "xyz"],
  ["表情只差半个编码", "😀", "😁"],
])("磁盘上那一版原样还原：%s", (_name, saved, text) => {
  stashUnsavedNote("w", { path: "a.md", text, saved, writing: `${saved}!` });
  expect(readUnsavedNotes("w")).toMatchObject([{ path: "a.md", text, saved, writing: `${saved}!` }]);
});

it("只多存改动的那一段，不把整篇存两遍", () => {
  const long = "长文".repeat(10_000);
  stashUnsavedNote("w", { path: "a.md", text: `${long}新`, saved: long, writing: null });
  expect([...storage.values()].join("").length).toBeLessThan(long.length + 500);
});

it("给了键就换掉那一条；别的笔记本的读不到", () => {
  const key = stashUnsavedNote("w", { path: "a.md", text: "1", saved: null, writing: null });
  expect(stashUnsavedNote("w", { path: "a.md", text: "2", saved: null, writing: null }, key)).toBe(key);
  stashUnsavedNote("w2", { path: "a.md", text: "3", saved: null, writing: null });
  expect(readUnsavedNotes("w").map((note) => note.text)).toEqual(["2"]);
});
