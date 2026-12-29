/**
 * 真机检查脚本的共用底座（`tools/isolated-chrome.mjs`）。
 * 不起浏览器：只验「去哪找 Chrome」「找不到时说清楚」「隔离代理默认拒绝」。
 * 隔离在真 Chrome 里有没有生效，由脚本每次运行时的 `assertIsolated()` 现场验。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import { join } from "node:path";
import test from "node:test";

import { chromeCandidates, findChrome, startIsolationProxy } from "../tools/isolated-chrome.mjs";

const TOOLS = join(import.meta.dirname, "..", "tools");

async function startServer(body) {
  const hits = [];
  const server = createServer((request, response) => {
    hits.push(request.url);
    response.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { hits, port: server.address().port, close: () => new Promise((done) => server.close(done)) };
}

/** 像浏览器那样经代理发一次明文请求；被拒绝时返回 null。 */
function viaProxy(proxyPort, url) {
  return new Promise((resolve) => {
    const request = httpRequest(
      { host: "127.0.0.1", port: proxyPort, path: url, headers: { host: new URL(url).host }, agent: false },
      (response) => {
        let text = "";
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () => resolve(text));
      },
    );
    request.on("error", () => resolve(null));
    request.end();
  });
}

/** 发一次 CONNECT；返回代理的首行应答，连接被直接断开时返回空串。 */
function connectVia(proxyPort, authority) {
  return new Promise((resolve) => {
    let text = "";
    const socket = netConnect(proxyPort, "127.0.0.1", () => socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`));
    socket.on("data", (chunk) => {
      text += chunk;
      socket.destroy();
    });
    socket.on("error", () => {});
    socket.on("close", () => resolve(text.split("\r\n")[0]));
  });
}

test("Chrome 查找位置：macOS 有应用目录，Windows 三处都还在", () => {
  assert.deepEqual(chromeCandidates({ platform: "darwin", env: {}, home: "/Users/me" }), [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Users/me/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ]);
  assert.deepEqual(chromeCandidates({ platform: "win32", env: { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" }, home: "C:\\Users\\me" }), [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe",
  ]);
});

test("找不到 Chrome 时列出找过的每个位置；CHROME_PATH 写错不会退回默认位置", () => {
  const nowhere = { platform: "darwin", env: {}, home: "/Users/me", exists: () => false };
  assert.throws(() => findChrome(nowhere), (error) => chromeCandidates(nowhere).every((path) => error.message.includes(path)));
  assert.throws(() => findChrome({ env: { CHROME_PATH: "/no/such/chrome" } }), /CHROME_PATH[\s\S]*\/no\/such\/chrome/);
});

for (const [script, exitCode] of [["cdp-inpage-check.mjs", 2], ["cdp-pick-check.mjs", 2], ["popup-shot.mjs", 0]]) {
  test(`${script} 找不到 Chrome：说清找过哪里，退出码 ${exitCode}`, () => {
    const result = spawnSync(process.execPath, [join(TOOLS, script)], {
      encoding: "utf8",
      env: { ...process.env, CHROME_PATH: "/no/such/chrome" },
    });
    assert.equal(result.status, exitCode);
    assert.match(result.stdout + result.stderr, /找不到 Chrome[\s\S]*\/no\/such\/chrome/);
  });
}

test("隔离代理默认拒绝：没放行的回环端口一个请求都收不到", async () => {
  const real = await startServer("真应用");
  const proxy = await startIsolationProxy();
  try {
    assert.equal(await viaProxy(proxy.port, `http://127.0.0.1:${real.port}/v1/health`), null);
    assert.equal(await connectVia(proxy.port, `127.0.0.1:${real.port}`), "");
    assert.deepEqual(real.hits, []);
    assert.deepEqual(proxy.blocked, [`127.0.0.1:${real.port}`, `127.0.0.1:${real.port}`]);
  } finally {
    await proxy.close();
    await real.close();
  }
});

test("隔离代理只把放行的地址转到指定端口", async () => {
  const mock = await startServer("假桥");
  const proxy = await startIsolationProxy({ routes: { "127.0.0.1:8795": mock.port } });
  try {
    assert.equal(await viaProxy(proxy.port, "http://127.0.0.1:8795/v1/health"), "假桥");
    assert.deepEqual(mock.hits, ["/v1/health"]);
    assert.deepEqual(proxy.blocked, []);
  } finally {
    await proxy.close();
    await mock.close();
  }
});

test("放开外网时，回环地址和桥端口段仍然拒绝", async () => {
  const proxy = await startIsolationProxy({ allowExternal: true });
  const refused = ["127.0.0.1:443", "localhost:443", "[::1]:443", "0.0.0.0:443", "example.com:8787", "example.com:8796"];
  try {
    for (const authority of refused) assert.equal(await connectVia(proxy.port, authority), "", authority);
    assert.equal(proxy.blocked.length, refused.length);
  } finally {
    await proxy.close();
  }
});
