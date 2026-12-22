import { describe, expect, it } from "vitest";
import { highlightCodeHtml } from "./codeHtml";

describe("阅读视图的代码着色", () => {
  it("用编辑器同一套 tok-* 类名，尖括号被转义", async () => {
    const html = await highlightCodeHtml('const a = "<b>";\n// 注释', "js");
    expect(html).toContain('<span class="tok-keyword">const</span>');
    expect(html).toContain("&lt;b&gt;");
    expect(html).toContain("\n");
    expect(html).not.toContain("<b>");
  });

  it("不认识的语言返回 null，保留原文", async () => {
    expect(await highlightCodeHtml("x", "没有这种语言")).toBeNull();
  });
});
