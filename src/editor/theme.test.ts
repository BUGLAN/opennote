/** 光标的偏移量在 `caret.ts` 里现量（见 `caret.test.ts`），这里只守主题规则确实用了它。 */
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
