import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_UI, type UiSettings } from "./types";

/**
 * 界面设置的读取：`ui.ts` 在模块加载时就读 `opennote.ui.v1`，
 * 所以每条用例先写好 localStorage 再重新加载模块，等同于一次启动。
 */
const stored = new Map<string, string>();

async function boot(raw: Record<string, unknown>) {
  stored.set("opennote.ui.v1", JSON.stringify(raw));
  vi.resetModules();
  return import("./ui");
}

function saved(): Record<string, unknown> {
  return JSON.parse(stored.get("opennote.ui.v1") ?? "{}") as Record<string, unknown>;
}

beforeEach(() => {
  stored.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("旧版本留下的界面设置", () => {
  const custom: Partial<UiSettings> = {
    theme: "night",
    appearance: "dark",
    fontSize: 18,
    lineHeight: 2,
    typewriter: true,
    showMarks: true,
    autoSave: "onFocusChange",
    sidebarWidth: 320,
    tabs: ["a.md", "归档/b.md"],
    activeId: "归档/b.md",
    lockedNotes: ["a.md"],
  };
  // 已经删掉的两个字段：旧数据里还会有。
  const legacy = { spellcheck: false, lastNoteId: "归档/b.md" };

  it("带着已删除的键也能启动，其他设置原样保留", async () => {
    const { getUi } = await boot({ ...DEFAULT_UI, ...custom, ...legacy });
    expect(getUi()).toMatchObject({ ...DEFAULT_UI, ...custom });
  });

  it("启动后再改一项，存回去的其他设置不丢", async () => {
    const { getUi, patchUi } = await boot({ ...DEFAULT_UI, ...custom, ...legacy });
    patchUi({ fontSize: 20 });
    expect(getUi()).toMatchObject({ ...DEFAULT_UI, ...custom, fontSize: 20 });
    expect(saved()).toMatchObject({ ...DEFAULT_UI, ...custom, fontSize: 20 });
  });
});
