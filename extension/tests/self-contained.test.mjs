/**
 * 「注入脚本必须自包含」的机械化校验。
 *
 * 为什么需要它：MV3 的 `chrome.scripting.executeScript({ func })` 会把函数 `toString()`
 * 之后丢进页面执行——函数体里只要引用了模块作用域的标识符（helper、常量、import），
 * 注入后就会 `ReferenceError`，而且**只在真机运行时才暴露**。
 * 这里用静态检查把这条不变量固定下来。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// 读 dist 一律走守卫：`build.mjs` 先删 dist 再逐文件重写（有半写窗口），
// 而 extension/** 是共享工作树 —— 别的 agent 的构建也会让「读到一半」变成可能。
// 守卫把这种情况判成**不可信**（DistUnstableError），不会让门禁拿半写产物下结论。
import { readStableDist } from "../tools/dist-guard.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");
}

/** 收集顶层的声明（粗略但足够：靠花括号深度判断，模板串里的 ${} 是配对的）。 */
function topLevelDeclarations(source) {
  const lines = stripComments(source).split("\n");
  const decls = [];
  let depth = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (
      depth === 0 &&
      /^(export\s+)?(async\s+)?function\s/.test(trimmed) === true
    ) {
      decls.push(trimmed);
    } else if (
      depth === 0 &&
      /^(import\s|export\s+(const|let|var|class|default)|const\s|let\s|var\s|class\s)/.test(trimmed)
    ) {
      decls.push(trimmed);
    }
    for (const char of line) {
      if (char === "{") depth += 1;
      else if (char === "}") depth = Math.max(0, depth - 1);
    }
  }
  return decls;
}

for (const file of ["src/content/extract-page.js", "src/content/clipboard.js", "src/content/fetch-images.js"]) {
  test(`${file} 只有 1 个顶层声明（可安全注入）`, () => {
    const source = readFileSync(join(ROOT, file), "utf8");
    const decls = topLevelDeclarations(source);
    assert.equal(decls.length, 1, `顶层声明不止一个：\n${decls.join("\n")}`);
    assert.match(
      decls[0],
      /^export (async )?function (extractPage\(options\)|copyInPage\(text\)|fetchImagesInPage\(options\))/,
    );
  });

  test(`${file} 没有 import / require / eval / 远程地址`, () => {
    const source = readFileSync(join(ROOT, file), "utf8");
    assert.ok(!/^\s*import\s/m.test(source), "注入脚本不能有 import");
    assert.ok(!/require\s*\(/.test(source), "注入脚本不能有 require");
    assert.ok(!/\beval\s*\(/.test(source), "注入脚本不能有 eval");
    assert.ok(!/new\s+Function\s*\(/.test(source), "注入脚本不能有 new Function");
    assert.ok(!/https?:\/\//.test(source), "注入脚本不能含远程地址");
  });
}

test("元素选择脚本：占位符在 src 里、已替换在 dist 里，且令牌以 :host 作用域注入", () => {
  const source = readFileSync(join(ROOT, "src/content/picker.js"), "utf8");
  assert.ok(source.includes('const TOKENS_CSS = "__OPENNOTE_TOKENS_CSS__";'), "src 里必须保留占位符字面量");

  const distFile = join(ROOT, "dist/content/picker.js");
  if (!existsSync(distFile)) {
    assert.fail("dist 还没构建：先跑 `node build.mjs`");
  }
  // 守卫：构建进行中（`.building`）或指纹对不上 → 抛 DistUnstableError（结果不可信，不是断言失败）。
  const built = readStableDist("content/picker.js");
  assert.ok(!built.includes('"__OPENNOTE_TOKENS_CSS__"'), "dist 里占位符未被替换");
  assert.ok(built.includes(":host{"), "dist 里应注入 :host 作用域的令牌");
  assert.ok(built.includes("--paper:"), "dist 里应包含令牌定义");
  assert.ok(built.includes(".op-box"), "dist 里应包含元素轮廓样式");
  assert.ok(!/https?:\/\//.test(built.replace(/http:\/\/www\.w3\.org/g, "")), "元素选择脚本不能含远程地址");
});

test("徽标底色：src 里是占位符，dist 里等于 tokens.css 的 --accent", () => {
  const source = readFileSync(join(ROOT, "src/background.js"), "utf8");
  assert.ok(source.includes('const BADGE_COLOR = "__OPENNOTE_ACCENT__";'), "src 里必须保留占位符字面量");
  assert.ok(source.includes("setBadgeBackgroundColor({ color: BADGE_COLOR })"), "徽标必须用 BADGE_COLOR");
  const accent = readStableDist("styles/tokens.css").match(/--accent:\s*([^;]+);/)[1].trim();
  assert.ok(readStableDist("background.js").includes(`const BADGE_COLOR = "${accent}";`), "dist 里的徽标底色必须等于 --accent");
});

test("㉝ 元素选择：只加一层 Shadow DOM 覆盖层，且点击三件套齐全（V14 的同口径单测）", () => {
  const source = stripComments(readFileSync(join(ROOT, "src/content/picker.js"), "utf8"));
  assert.ok(source.includes('attachShadow({ mode: "closed" })'), "覆盖层必须是 closed 的影子根");
  assert.ok(source.includes('HOST_ID = "opennote-pick-host"'), "宿主元素必须是 opennote-pick-host");
  assert.ok(source.includes("pointer-events:none"), "覆盖层必须 pointer-events:none（否则吃页面自己的 hover/click）");
  assert.ok(source.includes("preventDefault()"), "点击必须 preventDefault");
  assert.ok(source.includes("stopPropagation()"), "点击必须 stopPropagation");
  assert.ok(source.includes("stopImmediatePropagation()"), "点击必须 stopImmediatePropagation");
  assert.ok(source.includes('"Escape"'), "Esc 必须能取消");
  // 只准加覆盖层：不许改页面已有节点/样式（这是 ㉝ 的硬约束）
  for (const forbidden of ["innerHTML", "outerHTML", "document.body.style", "insertAdjacentHTML", "document.write", "classList.add"]) {
    assert.ok(!source.includes(forbidden), `不得使用 ${forbidden}（会改动宿主页面）`);
  }
  assert.ok(source.includes("host.remove()"), "退出时必须移除覆盖层");
  // 0.3.1 的删除：浮标与 selectionchange 不许回来
  assert.ok(!existsSync(join(ROOT, "src/content/float.js")), "选区浮标已删除（00 §6.15㉝）");
  assert.ok(!source.includes("selectionchange"), "元素选择不依赖文本选区");
});

test("popup 的 HTML 不引任何远程资源、不写内联脚本", () => {
  const html = readFileSync(join(ROOT, "src/popup/popup.html"), "utf8");
  // `placeholder="https://example.com/posts/local-first"` 是 03 §UI-01 C36 冻结的**示例占位符**：
  // 它只在输入框里显示灰字，浏览器不会去请求它。所以先剥掉 placeholder 属性再查远程地址。
  const noPlaceholders = html.replace(/placeholder="[^"]*"/g, 'placeholder=""');
  const bareHtml = html.replace(/<!--[\s\S]*?-->/g, "");
  assert.ok(!/https?:\/\/(?!www\.w3\.org)/.test(noPlaceholders), "popup.html 不得引远程资源（placeholder 示例除外）");
  assert.ok(!/<script(?![^>]*\bsrc=)/.test(html), "popup.html 不得有内联脚本（MV3 CSP）");
  // M1（task-24）：三区分段控件（radiogroup）随极简化退场。判据**不放宽**，换成等价的形态断言：
  // 取而代之的是「只有两个按钮」，且两个按钮都必须是真的 <button type="button">、文案逐字；
  // 同时反向断言 radiogroup **不再存在**（留着就是用户可见的死元素）。
  assert.ok(!html.includes('role="radiogroup"'), "三区分段控件已退场，不应再出现 radiogroup（死元素）");
  assert.match(bareHtml, /<button[^>]*type="button"[^>]*id="pick"[^>]*>选择当前元素</, "必须有「选择当前元素」按钮");
  assert.match(bareHtml, /<button[^>]*type="button"[^>]*id="extractPage"[^>]*>整页提取</, "必须有「整页提取」按钮");
  assert.ok(html.includes('role="status"'), "状态芯片必须是 role=status");
  assert.ok(html.includes('aria-live="polite"'), "状态芯片必须 aria-live=polite");
  assert.ok(html.includes('tabindex="-1"'), "芯片必须只读（tabindex=-1）");
  assert.ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(html), "不得使用 emoji");
});
