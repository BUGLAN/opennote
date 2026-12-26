/**
 * 命令面板的条目从哪来、什么时候构建。没有 DOM 测试栈，渲染走 `react-dom/server`
 * （同 `ConflictPanel.test.ts`）；「关着时不构建」靠两头守：条目只在面板组件里构建，
 * 而 `App.tsx` 只在打开时挂载它。
 */
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { LibraryState } from "../data/library";
import type { Folder, Note } from "../data/types";
import type { AppCommand } from "../lib/appCommands";
import { buildPaletteEntries, searchPalette, type PaletteSource } from "../lib/palette";
import { CommandPalette } from "./CommandPalette";

const TOTAL = 5000;

/** 第 i 篇的更新时间打散，让「最近更新」的顺序和编号、插入顺序都不一样。 */
const updatedAt = (i: number): number => (i * 7919) % TOTAL;

function note(i: number): Note {
  const folderId = `夹${i % 50}`;
  return {
    id: `${folderId}/笔记-${i}.md`,
    folderId,
    title: `笔记-${i}`,
    content: "",
    createdAt: 0,
    updatedAt: updatedAt(i),
    openedAt: 0,
    starred: false,
    tags: i % 10 ? [] : [`标签${i % 30}`],
    chars: 0,
    words: 0,
    trashed: false,
    trashedAt: null,
  };
}

const command = (id: string, label: string, enabled?: () => boolean): AppCommand => ({
  id,
  label,
  group: "笔记",
  icon: "note",
  enabled,
  run: vi.fn(),
});

function source(count: number, patch: Partial<PaletteSource> = {}): PaletteSource {
  const notes = Array.from({ length: count }, (_, i) => note(i));
  const folders = Array.from({ length: 50 }, (_, i) => ({ id: `夹${i}`, name: `夹${i}`, parentId: null }) as Folder);
  return {
    library: {
      notes: Object.fromEntries(notes.map((entry) => [entry.id, entry])),
      folders: Object.fromEntries(folders.map((entry) => [entry.id, entry])),
    } as unknown as LibraryState,
    commands: [command("new", "新建笔记"), command("off", "不可用", () => false)],
    headings: [{ level: 2, text: "小节", line: 7, pos: 0 }],
    onOpenNote: vi.fn(),
    onOpenTag: vi.fn(),
    onJumpToHeading: vi.fn(),
    ...patch,
  };
}

describe("命令面板的条目", () => {
  const big = source(TOTAL);
  const entries = buildPaletteEntries(big);

  it("5000 篇全部进候选，均匀抽 40 篇（含最早更新的）都能搜到并打开", () => {
    expect(entries.filter((entry) => entry.kind === "note")).toHaveLength(TOTAL);
    const byAge = Array.from({ length: TOTAL }, (_, i) => i).sort((a, b) => updatedAt(b) - updatedAt(a));
    const sample = [...Array.from({ length: 39 }, (_, k) => byAge[Math.floor(((k + 0.5) * TOTAL) / 39)]), byAge[TOTAL - 1]];
    for (const i of sample) {
      const hit = searchPalette(entries, `笔记-${i}`)[0];
      expect(hit.title).toBe(`笔记-${i}`);
      hit.run();
      expect(big.onOpenNote).toHaveBeenLastCalledWith(note(i).id);
    }
  });

  it("没输入时：命令 → 本页标题 → 最近更新的笔记，只列前 60 条", () => {
    const shown = searchPalette(entries, "");
    expect(shown).toHaveLength(60);
    expect(shown.slice(0, 2).map((entry) => entry.id)).toEqual(["cmd:new", "heading:0"]);
    const recent = Array.from({ length: TOTAL }, (_, i) => i).sort((a, b) => updatedAt(b) - updatedAt(a));
    expect(shown.slice(2).map((entry) => entry.title)).toEqual(recent.slice(0, 58).map((i) => `笔记-${i}`));
  });

  it("搜索结果也只列前 60 条，同分时最近更新的在前", () => {
    const shown = searchPalette(entries, "笔记");
    expect(shown).toHaveLength(60);
    // 标题越短分越高：一位数编号的十篇同分，彼此按更新时间排。
    const single = shown.filter((entry) => /^笔记-\d$/.test(entry.title)).map((entry) => Number(entry.title.slice(3)));
    expect(single).toEqual(Array.from({ length: 10 }, (_, i) => i).sort((a, b) => updatedAt(b) - updatedAt(a)));
  });

  it("标签排在笔记之后，`#` 只看标签，`>` 只看命令和本页标题", () => {
    expect(entries.slice(-3).map((entry) => [entry.title, entry.sub])).toEqual([
      ["#标签0", "167 篇笔记"],
      ["#标签10", "167 篇笔记"],
      ["#标签20", "166 篇笔记"],
    ]);
    expect(searchPalette(entries, "#").map((entry) => entry.id)).toEqual(["tag:标签0", "tag:标签10", "tag:标签20"]);
    expect(searchPalette(entries, ">").map((entry) => entry.id)).toEqual(["cmd:new", "heading:0"]);
    expect(searchPalette(entries, "> 新建").map((entry) => entry.id)).toEqual(["cmd:new"]);
  });
});

describe("条目只在面板打开时构建", () => {
  it("挂载面板时才读笔记库", () => {
    const base = source(100);
    const read = vi.fn();
    const library = new Proxy(base.library, {
      get(target, key, receiver) {
        if (key === "notes") read();
        return Reflect.get(target, key, receiver);
      },
    });
    const element = createElement(CommandPalette, { ...base, library, mode: "all", onClose: () => {} });
    expect(read).not.toHaveBeenCalled();
    const html = renderToStaticMarkup(element);
    expect(read).toHaveBeenCalled();
    expect(html.split('class="palette__item ').length - 1 + html.split('class="palette__item"').length - 1).toBe(60);
  });

  it("App 只在打开时挂载面板，自己不构建条目，也不随笔记库重算标签汇总", () => {
    const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    expect(app).toMatch(/<Presence>\s*\{palette \? \(\s*<CommandPalette\b/);
    expect(app).not.toMatch(/buildPaletteEntries|PaletteEntry/);
    // 标签汇总只剩编辑器 # 补全用，补全弹出时才现算。
    expect(app.match(/allTags\(/g)).toHaveLength(1);
    expect(app).toMatch(/getTags=\{\(\) => allTags\(library\)/);
  });
});
