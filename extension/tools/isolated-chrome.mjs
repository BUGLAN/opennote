/**
 * 真机检查脚本共用：找 Chrome，以及起一个**碰不到本机真实 Opennote** 的 Chrome。
 *
 * 为什么要隔离：扩展的 service worker 会依次探测 127.0.0.1:8787–8796。用户的桌面版开着时，
 * 检查脚本装进去的扩展会连上它，把测试内容写进真实的笔记。
 *
 * 怎么隔离：Chrome 的全部流量走本进程里的代理，代理**默认拒绝**，只放行脚本自己起的服务。
 *   - `<-loopback>` 去掉 Chrome 对回环地址的隐式直连，否则 127.0.0.1 根本不经过代理；
 *   - 命令行代理会被企业策略覆盖，所以装扩展之前必须先 `assertIsolated()` 现场验一次。
 * 隔离只在这里，装进去的仍是原样的 `dist`。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";

import { BRIDGE_PORTS } from "../src/lib/bridge.js";

/* ────────────────────────── 找 Chrome ────────────────────────── */

/** 设了 `CHROME_PATH` 就只认它：写错了要报出来，不悄悄换成别的 Chrome。 */
export function chromeCandidates({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (env.CHROME_PATH) return [env.CHROME_PATH];
  if (platform === "win32") {
    return [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      env.LOCALAPPDATA ? win32.join(env.LOCALAPPDATA, "Google\\Chrome\\Application\\chrome.exe") : "",
    ].filter(Boolean);
  }
  if (platform === "darwin") {
    const app = "Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    return [`/${app}`, posix.join(home, app)];
  }
  return ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"];
}

export function findChrome({ exists = existsSync, ...where } = {}) {
  const candidates = chromeCandidates(where);
  const found = candidates.find((path) => exists(path));
  if (found) return found;
  const source = (where.env || process.env).CHROME_PATH ? "CHROME_PATH 指向的文件不存在" : "可以用环境变量 CHROME_PATH 指定";
  throw new Error(`找不到 Chrome（${source}）。找过：\n${candidates.map((path) => `  ${path}`).join("\n")}`);
}

/* ────────────────────────── 隔离代理 ────────────────────────── */

function isLoopback(hostname) {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "[::1]" || hostname === "0.0.0.0" || hostname.startsWith("127.");
}

/**
 * @param {object} options
 * @param {Record<string, number>} [options.routes] 放行表：`"主机:端口"` → 本机实际端口
 * @param {boolean} [options.allowExternal] 验真实站点时放开外网；回环地址与桥端口段仍然拒绝
 */
export async function startIsolationProxy({ routes = {}, allowExternal = false } = {}) {
  const blocked = [];
  const tunnels = new Set();

  /** 返回真正要连的地址；null = 拒绝（并记账）。 */
  const resolveTarget = (url) => {
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    const key = `${url.hostname}:${port}`;
    if (Object.hasOwn(routes, key)) return { host: "127.0.0.1", port: routes[key] };
    if (allowExternal && !isLoopback(url.hostname) && !BRIDGE_PORTS.includes(port)) return { host: url.hostname, port };
    blocked.push(key);
    return null;
  };

  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://proxy.invalid");
    const target = resolveTarget(url);
    // 直接断开而不是回 502：扩展看到的必须和「端口没人监听」一样是网络错误，不是一份 HTTP 应答
    if (!target) return void request.socket.destroy();
    const upstream = httpRequest(
      { ...target, method: request.method, path: url.pathname + url.search, headers: request.headers },
      (reply) => {
        response.writeHead(reply.statusCode, reply.headers);
        reply.pipe(response);
      },
    );
    upstream.on("error", () => request.socket.destroy());
    request.pipe(upstream);
  });
  server.on("connect", (request, client, head) => {
    tunnels.add(client);
    client.on("close", () => tunnels.delete(client));
    client.on("error", () => client.destroy());
    const target = resolveTarget(new URL(`https://${request.url}`));
    if (!target) return void client.destroy();
    const upstream = netConnect(target.port, target.host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: server.address().port,
    blocked,
    close: () =>
      new Promise((done) => {
        server.close(done);
        server.closeAllConnections();
        for (const socket of tunnels) socket.destroy();
      }),
  };
}

/* ────────────────────────── 隔离的 Chrome ────────────────────────── */

/**
 * 起一个独立 profile、全部流量走隔离代理的 headless Chrome。
 * 调用方连上 CDP 之后、装扩展之前必须先 `await assertIsolated(browser)`。
 */
export async function launchIsolatedChrome({ chrome, debugPort, profilePrefix, routes, allowExternal, url }) {
  const proxy = await startIsolationProxy({ routes, allowExternal });
  const profile = mkdtempSync(join(tmpdir(), profilePrefix));
  const child = spawn(
    chrome,
    [
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profile}`,
      `--proxy-server=http://127.0.0.1:${proxy.port}`,
      "--proxy-bypass-list=<-loopback>",
      "--enable-unsafe-extension-debugging",
      "--headless=new",
      "--no-first-run",
      "--no-default-browser-check",
      "--use-mock-keychain",
      "--window-size=1280,900",
      url,
    ],
    { stdio: "ignore", detached: false },
  );
  const exited = new Promise((resolve) => {
    child.once("exit", resolve);
    child.once("error", resolve);
  });
  const removeProfile = () => rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  // Ctrl-C 与中途 process.exit() 走不到 finally，这里兜住自己起的进程和目录
  const onExit = () => {
    child.kill("SIGKILL");
    removeProfile();
  };
  const onInterrupt = () => process.exit(130);
  process.once("exit", onExit);
  process.once("SIGINT", onInterrupt);

  return {
    blocked: proxy.blocked,

    /** 让 Chrome 去访问一个没放行的本机端口：代理必须拦到，那个端口必须一个请求都没收到。 */
    async assertIsolated(browser) {
      let leaked = 0;
      const canary = createServer((_request, response) => {
        leaked += 1;
        response.end();
      });
      await new Promise((resolve) => canary.listen(0, "127.0.0.1", resolve));
      const key = `127.0.0.1:${canary.address().port}`;
      try {
        const { targetId } = await browser.send("Target.createTarget", { url: `http://${key}/` });
        const deadline = Date.now() + 10000;
        while (!leaked && !proxy.blocked.includes(key) && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50));
        await browser.send("Target.closeTarget", { targetId });
        if (leaked || !proxy.blocked.includes(key)) {
          throw new Error(`隔离没有生效（${leaked ? "请求直连到了本机端口" : "代理没有收到请求"}），不装扩展，已中止。`);
        }
      } finally {
        canary.closeAllConnections();
        canary.close();
      }
    },

    async close() {
      child.kill();
      const force = setTimeout(() => child.kill("SIGKILL"), 5000);
      await exited;
      clearTimeout(force);
      await proxy.close();
      removeProfile();
      process.off("exit", onExit);
      process.off("SIGINT", onInterrupt);
    },
  };
}
