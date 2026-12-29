import { describe, expect, it } from "vitest";
import { extractHeadings } from "./outline";
import { renderReadingMarkdown } from "./readingMarkdown";
import { splitFrontMatter } from "./utils";
import { renderMarkdown } from "./markdown";

describe("renderReadingMarkdown", () => {
  it("行内公式渲染成占位，原文留在 data-tex 里", () => {
    const html = renderReadingMarkdown("质能 $E = mc^2$ 方程");
    expect(html).toContain('<span class="md-math" data-tex="E = mc^2">E = mc^2</span>');
  });

  it("与编辑器同一条边界：`$ x$`、`$x $`、货币写法不算公式", () => {
    expect(renderReadingMarkdown("价格 $ 5 和 $10")).not.toContain("md-math");
    expect(renderReadingMarkdown("a $x $ b")).not.toContain("md-math");
    expect(renderReadingMarkdown("转义 \\$x$ 不算")).not.toContain("md-math");
  });

  it("单行与多行块公式", () => {
    expect(renderReadingMarkdown("$$a+b$$")).toContain('<div class="md-math math-block" data-tex="a+b">');
    const multi = renderReadingMarkdown("$$\n\\int_0^1 x\\,dx\n= \\frac12\n$$\n\n后文");
    expect(multi).toContain('data-tex="\\int_0^1 x\\,dx\n= \\frac12"');
    expect(multi).toContain("<p>后文</p>");
  });

  it("没收尾的块公式停在空行，后面的段落不被吞掉", () => {
    const html = renderReadingMarkdown("$$\nx^2\n\n# 标题\n\n正文");
    expect(html).toContain('data-tex="x^2"');
    expect(html).toContain('<h1 data-line="4">标题</h1>');
    expect(html).toContain("<p>正文</p>");
  });

  it("mermaid 围栏渲染成图表占位，其他围栏照旧是代码块", () => {
    const html = renderReadingMarkdown("```mermaid\ngraph TD\n  A-->B\n```\n\n```js\nlet a = 1 < 2;\n```");
    expect(html).toContain('<div class="mermaid-block" data-mermaid="">graph TD\n  A--&gt;B\n</div>');
    expect(html).toContain('<code class="language-js">let a = 1 &lt; 2;\n</code>');
  });

  it("代码里的 $ 不当公式", () => {
    expect(renderReadingMarkdown("`$a$`")).toBe("<p><code>$a$</code></p>\n");
  });

  it("高亮、双链、任务列表照编辑器渲染，不露出标记", () => {
    expect(renderReadingMarkdown("a ==重**点**== b")).toBe("<p>a <mark>重<strong>点</strong></mark> b</p>\n");
    expect(renderReadingMarkdown("a == b\n\n==  ==")).not.toContain("<mark>");
    expect(renderReadingMarkdown("见 [[周报#本周]]")).toContain('data-wiki="周报" class="md-wikilink">周报#本周</a>');

    const tasks = renderReadingMarkdown("- [ ] 未完成\n- [x] 已完成\n- [链接](a.md)");
    expect(tasks.match(/class="task-list-item"/g)).toHaveLength(2);
    expect(tasks).toContain('<input type="checkbox" class="task-checkbox" disabled="">未完成');
    expect(tasks).toContain('<input type="checkbox" class="task-checkbox" disabled="" checked="">已完成');
  });

  it("单个回车换行；独占一行的图片带居中类，夹在文字里的不带", () => {
    expect(renderReadingMarkdown("第一行\n第二行")).toContain("<br>");
    expect(renderReadingMarkdown("![图](a.png)")).toContain('<p class="md-media-line">');
    expect(renderReadingMarkdown("前 ![图](a.png)")).not.toContain("md-media-line");
  });

  it("代码块带语言标签，没写语言的不带", () => {
    expect(renderReadingMarkdown("```js\n1\n```")).toContain('<pre><span class="code-lang">js</span><code');
    expect(renderReadingMarkdown("```\n1\n```")).not.toContain("code-lang");
  });

  it("除标题上的行号外，其余与导出管线一致", () => {
    const source = "# 标题\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n文字 ![图](a.assets/x.png)";
    expect(renderReadingMarkdown(source).replace(' data-line="1"', "")).toBe(renderMarkdown(source));
  });

  it("标题带行号，和大纲抽出来的行号一致（算上切掉的 front matter）", () => {
    const note = "---\ntags: [a]\n---\n# 一\n\n正文\n\n```\n# 不是标题\n```\n\n## 二 `码`\n";
    const { body, bodyLineOffset } = splitFrontMatter(note);
    const html = renderReadingMarkdown(body, bodyLineOffset);
    const lines = [...html.matchAll(/<h\d data-line="(\d+)">/g)].map((match) => Number(match[1]));
    expect(lines).toEqual([4, 12]);
    expect(lines).toEqual(extractHeadings(note).map((heading) => heading.line));
  });

  it("标题和上下文字之间没有空行的标出来，空行、笔记的头尾不标", () => {
    const tight = (source: string) =>
      [...renderReadingMarkdown(source).matchAll(/<h\d([^>]*)>/g)].map((match) => /data-tight="([^"]*)"/.exec(match[1])?.[1] ?? "");
    expect(tight("# 一\n\n正文\n\n## 二\n")).toEqual(["", ""]);
    expect(tight("# 一\n正文\n## 二\n\n正文\n### 三")).toEqual(["below", "above", "above"]);
    expect(tight("# 一\r\n正文\r\n\r\n二\r\n---\r\n正文")).toEqual(["below", "below"]);
    expect(tight("> 引\n>\n> # 一\n>\n> 正文")).toEqual([""]);
  });
});
