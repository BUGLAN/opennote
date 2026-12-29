/**
 * 令牌块什么时候在、什么时候不在（真的跑 `popup.js`，不是扫源码）。
 *
 * 令牌块是常驻元素，`render()` 只换 `#region`。它曾经只有「露出来」没有「收起来」：
 * 连接成功后，右上角已经是「本地接口已开启」，它还在说「还没有配置访问令牌」。
 *
 * 宿主是下面这个最小 DOM：只实现 popup.js 用到的那几样，节点与初始 `hidden` 都从 popup.html 读。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { userMessage } from "../src/lib/errors.js";
import { STATE } from "../src/lib/state.js";

const POPUP_DIR = join(import.meta.dirname, "..", "src", "popup");
const HTML = readFileSync(join(POPUP_DIR, "popup.html"), "utf8").replace(/<!--[\s\S]*?-->/g, "");
const TOKEN = `opn_${"T".repeat(43)}`;
const NOT_CONFIGURED = "这个客户端还没有配置访问令牌";

class FakeNode {
  constructor(tag = "#fragment") {
    Object.assign(this, { tag, childNodes: [], attributes: {}, dataset: {}, style: {}, listeners: {}, hidden: false, value: "", text: "" });
  }
  get textContent() { return this.text + this.childNodes.map((node) => node.textContent).join(""); }
  set textContent(value) { this.childNodes = []; this.text = String(value); }
  append(...nodes) { for (const node of nodes) this.appendChild(node); }
  appendChild(node) {
    if (node.tag === "#fragment") for (const child of node.childNodes) this.childNodes.push(child);
    else this.childNodes.push(node);
    return node;
  }
  insertBefore(node) { return this.appendChild(node); }
  replaceChildren(...nodes) { this.text = ""; this.childNodes = []; this.append(...nodes); }
  remove() {}
  querySelectorAll() { return []; }
  closest() { return null; }
  focus() {}
  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
  click(target = this) { for (const handler of this.listeners.click || []) handler({ target, stopPropagation() {}, preventDefault() {} }); }
}

function snapshotOf(stateId, { hasToken, ...extra }) {
  return {
    ok: true,
    tab: { id: 1, url: "https://example.com/a" },
    extraction: { url: "https://example.com/a", pageTitle: "标题", article: { title: "标题", markdown: "正文", chars: 2 } },
    restricted: false,
    extractionFailed: false,
    pickedElement: null,
    stateId,
    settings: { hasToken, tokenTail: hasToken ? "TTTT" : null, notePaths: [], pendingCount: 0 },
    ...extra,
  };
}

let instance = 0;
/** 打开一次弹窗。`replies` 可以在测试中途改：下一条消息就按新的回。 */
async function openPopup(replies) {
  const nodes = {};
  for (const [, tag, attributes, text] of HTML.matchAll(/<([a-z]+)\b([^>]*\bid="[^"]+"[^>]*)>([^<]*)/g)) {
    const node = new FakeNode(tag);
    node.hidden = /\shidden(\s|$)/.test(attributes);
    node.text = text;
    nodes[attributes.match(/\bid="([^"]+)"/)[1]] = node;
  }
  const timers = [];
  globalThis.document = {
    getElementById: (id) => nodes[id] || null,
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createTextNode: (text) => Object.assign(new FakeNode("#text"), { text }),
    createDocumentFragment: () => new FakeNode(),
    documentElement: new FakeNode("html"),
    addEventListener() {},
  };
  globalThis.window = { close() {} };
  globalThis.chrome = {
    runtime: {
      lastError: null,
      sendMessage(message, callback) {
        const reply = replies[message.type.replace("opennote:", "")];
        queueMicrotask(() => callback(typeof reply === "function" ? reply(message) : reply));
      },
    },
  };
  // 定时器只记下来、由测试决定何时到点：弹窗里的 3 秒提示与 10 秒超时不该拖慢用例
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  globalThis.setTimeout = (run, ms) => timers.push({ run, ms });
  globalThis.clearTimeout = (id) => { if (timers[id - 1]) timers[id - 1].run = null; };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const popup = {
    nodes,
    settle,
    async expire(ms) {
      for (const timer of timers) if (timer.ms === ms && timer.run) { const { run } = timer; timer.run = null; run(); }
      await settle();
    },
    async connect(token) { nodes.tokenInput.value = token; nodes.tokenSave.click(); await settle(); },
    async menu(action) {
      const item = { dataset: { action }, disabled: false };
      nodes.menu.click({ closest: () => item });
      await settle();
    },
    /** 用户此刻在令牌块里看得见什么。 */
    view() {
      if (nodes.tokenRow.hidden) return "没有";
      if (!nodes.tokenSaved.hidden) return `已保存 ${nodes.tokenCode.textContent}`;
      return nodes.tokenInputRow.hidden ? "只有说明" : `输入框｜${nodes.tokenMain.hidden ? "" : nodes.tokenMain.textContent}`;
    },
    restore() { Object.assign(globalThis, real); },
  };
  instance += 1;
  await import(`${pathToFileURL(join(POPUP_DIR, "popup.js")).href}?case=${instance}`);
  await settle();
  return popup;
}

const preview = { ok: true, preview: { title: "标题" } };
/** 每次给新的一份：弹窗会改自己手上的快照。 */
const connected = () => snapshotOf(STATE.CONNECTED, { hasToken: true });

test("连接成功：令牌块立刻收起；提示消失之后、关掉重开之后都一样", async (t) => {
  const replies = { load: snapshotOf(STATE.NEEDS_PAIRING, { hasToken: false }), preview, "set-token": { ok: true, reply: { ok: true } }, retry: connected() };
  const popup = await openPopup(replies);
  t.after(() => popup.restore());
  assert.ok(popup.view().startsWith(`输入框｜${NOT_CONFIGURED}`), popup.view());

  await popup.connect(TOKEN);
  assert.equal(popup.nodes.clip.dataset.state, STATE.CONNECTED);
  assert.equal(popup.view(), "没有");
  assert.equal(popup.nodes.tokenInput.value, "", "令牌不留在输入框里");
  await popup.expire(3000);
  assert.equal(popup.view(), "没有");
  popup.restore();

  const reopened = await openPopup({ load: connected(), preview });
  assert.equal(reopened.nodes.clip.dataset.state, STATE.CONNECTED);
  assert.equal(reopened.view(), "没有");
  reopened.restore();
});

test("令牌错误：收到的是「令牌不正确」和输入框，换成对的之后才收起", async (t) => {
  const replies = { load: snapshotOf(STATE.NEEDS_PAIRING, { hasToken: false }), preview, "set-token": { ok: true, reply: { ok: true } }, retry: snapshotOf(STATE.TOKEN_INVALID, { hasToken: true }) };
  const popup = await openPopup(replies);
  t.after(() => popup.restore());
  await popup.connect(TOKEN);
  assert.equal(popup.view(), `输入框｜${userMessage("IMP-2002")}`);
  await popup.expire(3000);
  assert.equal(popup.view(), `输入框｜${userMessage("IMP-2002")}`);

  await popup.connect("opn_短了");
  assert.equal(popup.nodes.tokenError.hidden, false);
  await popup.expire(3000);
  assert.equal(popup.nodes.tokenError.hidden, false, "重绘不许把格式错误那一句抹掉");

  replies.retry = connected();
  await popup.connect(TOKEN);
  assert.equal(popup.view(), "没有");
});

test("连不上桌面版：没配过令牌就继续要令牌；配过就只说接口没开", async (t) => {
  const off = (hasToken) => snapshotOf(STATE.INTERFACE_OFF, { hasToken });
  const popup = await openPopup({ load: off(false), preview, "set-token": { ok: true, reply: { ok: true } }, retry: off(true) });
  t.after(() => popup.restore());
  assert.ok(popup.view().startsWith(`输入框｜${NOT_CONFIGURED}`), popup.view());
  assert.ok(popup.nodes.region.textContent.includes("IMP-1001"));

  await popup.connect(TOKEN);
  assert.equal(popup.view(), "没有");
  assert.ok(popup.nodes.region.textContent.includes("令牌已保存"));
  await popup.expire(3000);
  assert.equal(popup.view(), "没有");
  assert.ok(popup.nodes.region.textContent.includes("IMP-1001"), "接口没开这件事照样要说");
});

test("令牌存好了、但后台没回话：只说没读到页面，不说没配过令牌", async (t) => {
  const popup = await openPopup({ load: snapshotOf(STATE.NEEDS_PAIRING, { hasToken: false }), preview, "set-token": { ok: true, reply: { ok: true } }, retry: { ok: false } });
  t.after(() => popup.restore());
  await popup.connect(TOKEN);
  assert.equal(popup.view(), "没有");
  assert.ok(popup.nodes.region.textContent.includes("没能读到页面。"), popup.nodes.region.textContent);
});

test("读不到页面：没配令牌、令牌不对时令牌块照样在", async (t) => {
  for (const [stateId, hasToken, message] of [
    [STATE.NEEDS_PAIRING, false, userMessage("IMP-2001")],
    [STATE.TOKEN_INVALID, true, userMessage("IMP-2002")],
  ]) {
    const popup = await openPopup({ load: snapshotOf(stateId, { hasToken, extractionFailed: true }), preview: { ok: false } });
    t.after(() => popup.restore());
    assert.equal(popup.view(), `输入框｜${message}`);
    popup.restore();
  }
});

test("令牌之后被吊销：剪藏被拒后令牌块回来，后面的重绘不许把它收走", async (t) => {
  const popup = await openPopup({
    load: connected(),
    preview,
    submit: { ok: true, reply: { status: "error", code: "IMP-2002", label: userMessage("IMP-2002"), state: STATE.TOKEN_INVALID } },
  });
  t.after(() => popup.restore());
  assert.equal(popup.view(), "没有");
  popup.nodes.primary.click({ closest: () => null });
  await popup.settle();
  assert.equal(popup.view(), `输入框｜${userMessage("IMP-2002")}`);

  popup.nodes.extractPage.click();
  await popup.expire(140); // 预览回来，整屏重绘一次
  assert.equal(popup.view(), `输入框｜${userMessage("IMP-2002")}`);
});

test("插件设置：打开看得到尾 4 位，关上就收起；点过「重新粘贴令牌」再关也一样", async (t) => {
  const popup = await openPopup({ load: connected(), preview });
  t.after(() => popup.restore());
  await popup.menu("settings");
  assert.equal(popup.view(), "已保存 opn_••••••••••••TTTT");
  await popup.menu("settings");
  assert.equal(popup.view(), "没有");

  await popup.menu("settings");
  popup.nodes.tokenRepaste.click();
  assert.equal(popup.view(), "输入框｜", "旧令牌还有效，只要输入框，不说没配置过");
  assert.equal(popup.nodes.tokenHint.hidden, false, "令牌在哪里拿那一行还在");
  await popup.menu("settings");
  assert.equal(popup.view(), "没有", "旧令牌还在，不能说没配过");
  await popup.menu("settings");
  assert.equal(popup.view(), "已保存 opn_••••••••••••TTTT");
});

test("插件设置：本来就没配过令牌时，照样说没配置过", async (t) => {
  const popup = await openPopup({ load: snapshotOf(STATE.NEEDS_PAIRING, { hasToken: false }), preview });
  t.after(() => popup.restore());
  await popup.menu("settings");
  assert.ok(popup.view().startsWith(`输入框｜${NOT_CONFIGURED}`), popup.view());
});

test("清除本地令牌：连不上桌面版时也回到输入框，不留旧令牌的尾号", async (t) => {
  const popup = await openPopup({ load: connected(), preview, "forget-token": { ok: true }, retry: snapshotOf(STATE.INTERFACE_OFF, { hasToken: false }) });
  t.after(() => popup.restore());
  await popup.menu("settings");
  await popup.menu("settings");
  popup.nodes.tokenConfirmYes.click();
  await popup.settle();
  assert.ok(popup.view().startsWith(`输入框｜${NOT_CONFIGURED}`), popup.view());
});
