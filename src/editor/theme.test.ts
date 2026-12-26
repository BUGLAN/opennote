/** 只守 `theme.ts` 里容易被改坏的规则。光标偏移量在 `caret.ts` 里现量（见 `caret.test.ts`）。 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const SOURCE = readFileSync(new URL("./theme.ts", import.meta.url), "utf8");

/** 光标那条规则本体：从选择器起到它的 `}`（注释里的举例不算规则）。 */
const CURSOR_RULE = (SOURCE.match(/"\.cm-cursor, \.cm-dropCursor":\s*\{[\s\S]*?\n  \},/) || [])[0] || "";

describe("editorTheme 的光标规则", () => {
  it("规则在（删掉它，汉字行的光标又会拖到字脚下面）", () => {
    expect(CURSOR_RULE).not.toBe("");
  });

  it("偏移量取现量的变量，不写死数值", () => {
    expect(CURSOR_RULE).toContain('transform: "translateY(var(--caret-shift))"');
  });

  it("强调色与 2px 宽度不变（DESIGN.md 的「光标」那一行）", () => {
    expect(CURSOR_RULE).toMatch(/borderLeft: "2px solid var\(--accent\)"/);
    expect(CURSOR_RULE).toMatch(/borderRadius: "1px"/);
  });
});

describe("editorTheme 的正文栏", () => {
  const CONTENT_RULE = (SOURCE.match(/"\.cm-content":\s*\{[\s\S]*?\n  \},/) || [])[0] || "";
  const APP_CSS = readFileSync(new URL("../styles/app.css", import.meta.url), "utf8");

  it("左右没有内边距（有的话多行选区的左缘会比文字多伸出去）", () => {
    expect(CONTENT_RULE).toMatch(/padding: "\S+ 0 \S+"/);
  });

  it("与阅读视图用同一个宽度，上锁解锁时文字不左右跳", () => {
    expect(CONTENT_RULE).toContain('width: "var(--column-w)"');
    expect(APP_CSS).toMatch(/\n\.reading \{[^}]*width: var\(--column-w\);/);
  });
});
