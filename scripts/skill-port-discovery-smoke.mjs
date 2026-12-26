/**
 * Skill 端口发现顺序的自测：**「先读 `bridge.json.port`，读不到再扫 8787–8796」**。
 *
 * 为什么需要它：`8787–8796` 完全可能整段被 Windows 的系统保留段吃掉（`EACCES`），
 * 那时桥会绑在**段外**的端口上 —— 一个只会盲扫固定段的脚本**永远找不到它**。
 * 这条自测用「伪造 userData + 桥替身」把那个现场造出来，且不碰任何真实笔记本。
 *
 * **隔离是硬要求**：开发机上多半正开着 Opennote，真实的 bridge.json 里有真实令牌。
 *   - 子进程的主目录和各平台的 userData 目录都指到临时目录，`OPENNOTE_*` 环境变量不传下去；
 *   - 子进程启动时先装一道守卫：主目录不是临时目录，或者要连的不是本脚本起的替身，立刻退出。
 *     所以就算端口发现坏了、退回去扫 8787，也连不到正在运行的 Opennote。
 *
 * 用法：`node scripts/skill-port-discovery-smoke.mjs`
 * 退出码：0 = 通过；1 = 失败；2 = 夹具自身没跑起来（不算通过）。
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const SCRIPT = path.join(ROOT, ".agents", "skills", "opennote-ingest", "scripts", "opennote-ingest.mjs");

const TOKEN = `opn_${"a".repeat(43)}`;
/** 替身的身份：每次运行都不同，用来确认对面就是本脚本起的服务。 */
const STAND_IN = `stand-in-${randomUUID()}`;
/** 守卫拦下越界访问时的退出码。 */
const GUARD_EXIT = 97;

/** 子进程里最先执行的守卫（`--require`）。 */
const GUARD_SOURCE = `"use strict";
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const refuse = (reason) => {
  fs.writeSync(2, "隔离守卫：" + reason + "\\n");
  process.exit(${GUARD_EXIT});
};
const home = process.env.SMOKE_HOME;
const port = Number(process.env.SMOKE_PORT);
if (!home || os.homedir() !== home) refuse("主目录不是临时目录：" + os.homedir());
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  // net.connect() 会先把参数归一成数组再传进来；直接调用时还是原样的参数。
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  const target = first && typeof first === "object" ? first : { port: first, host: second };
  if (Number(target.port) !== port || target.host !== "127.0.0.1") {
    refuse("只允许连 127.0.0.1:" + port + "，实际要连 " + target.host + ":" + target.port);
  }
  return connect.apply(this, args);
};
`;

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "opennote-skill-e2e-")));
const home = path.join(base, "home");
/** 与 opennote-ingest.mjs 的 `userDataDir()` 同一套按平台取目录的规则。 */
const configRoot = {
  win32: path.join(home, "AppData", "Roaming"),
  darwin: path.join(home, "Library", "Application Support"),
}[process.platform] ?? path.join(home, ".config");
const userData = path.join(configRoot, "opennote");
const notebook = path.join(base, "notes");
const guard = path.join(base, "guard.cjs");

/** 替身收到的请求，用来证明子进程真的是跟它对话的。 */
const requests = [];

const server = http.createServer((req, res) => {
  requests.push({ url: req.url, authorization: req.headers.authorization ?? null });
  const send = (code, body) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.url === "/v1/health") {
    return send(200, {
      ok: true,
      result: {
        bridge: "running",
        spec: "opennote.import/v1",
        app: STAND_IN,
        port: server.address().port,
        workspace: { open: true, name: path.basename(notebook) },
        inbox: true,
        inboxMode: "inbox",
        authRequired: true,
        time: new Date().toISOString(),
      },
    });
  }
  // 鉴权探针：令牌对 → 回「这个 importId 不存在」（= 探针成功，与真桥同款语义）。
  if (req.url.startsWith("/v1/imports/")) {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      return send(401, { ok: false, error: { code: "IMP-2002" } });
    }
    return send(404, { ok: false, error: { code: "IMP-4017" } });
  }
  return send(404, { ok: false, error: { code: "IMP-4040" } });
});

/**
 * 起替身，端口由系统分配。系统恰好给了 `8787–8796` 里的端口时换一个：
 * 这条自测要模拟的就是「桥绑在段外」。
 */
async function listenOutsideFrozenRange() {
  for (;;) {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address();
    if (port < 8787 || port > 8796) return port;
    await new Promise((resolve) => server.close(resolve));
  }
}

function childEnv(port) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("OPENNOTE_") && name !== "NODE_OPTIONS"),
  );
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    SMOKE_HOME: home,
    SMOKE_PORT: String(port),
  };
}

/**
 * 必须用**异步** spawn：`spawnSync` 会阻塞父进程的事件循环，而桥替身就跑在父进程里 ——
 * 那样子进程发来的请求永远没人应答，只会超时（第一版就栽在这儿）。
 */
function runSkillCheck(port) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--require", guard, SCRIPT, "--check", "--json"], {
      env: childEnv(port),
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

/** 逐条核对，返回不符合的项。 */
function problemsIn(report, port) {
  const problems = [];
  const expect = (label, actual, expected) => {
    if (actual !== expected) problems.push(`${label} 应为 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
  };
  expect("ok", report.ok, true);
  expect("bridge.how", report.bridge?.how, "bridge.json.port");
  expect("bridge.endpoint", report.bridge?.endpoint, `http://127.0.0.1:${port}`);
  expect("bridge.app", report.bridge?.app, STAND_IN);
  expect("token.source", report.token?.source, path.join(userData, "bridge.json"));
  expect("token.auth", report.token?.auth, "ok");
  expect("workspace.root", report.workspace?.root, notebook);
  expect("替身收到的令牌", requests.find((item) => item.url.startsWith("/v1/imports/"))?.authorization, `Bearer ${TOKEN}`);
  return problems;
}

async function main() {
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(notebook, { recursive: true });
  fs.writeFileSync(guard, GUARD_SOURCE);

  const port = await listenOutsideFrozenRange();
  // 先自检替身：否则失败原因是夹具，不是 Skill。
  const health = await fetch(`http://127.0.0.1:${port}/v1/health`).then((response) => response.json());
  if (health.result?.app !== STAND_IN) {
    console.log(`夹具问题：127.0.0.1:${port} 上回答的不是本脚本起的替身，没有运行 Skill`);
    return 2;
  }
  requests.length = 0;

  // 桥公布的端口 = 替身的端口（**不在冻结段里**）；令牌沿用脚本已经在读的那个键。
  fs.writeFileSync(
    path.join(userData, "bridge.json"),
    JSON.stringify({ version: 2, tokenPlaintext: TOKEN, enabled: true, port, startPort: port }, null, 2),
  );
  fs.writeFileSync(path.join(userData, "recent-workspaces.json"), JSON.stringify([notebook]));

  const run = await runSkillCheck(port);
  console.log(`桥绑在段外（${port}）时的 --check：`);
  console.log(run.stdout.trim() || "(空)");
  if (run.stderr.trim()) console.log(run.stderr.trim());
  if (run.status !== 0) {
    console.log(`\nFAIL Skill 退出码 ${run.status}${run.status === GUARD_EXIT ? "：被隔离守卫拦下" : ""}`);
    return 1;
  }

  const problems = problemsIn(JSON.parse(run.stdout), port);
  if (problems.length > 0) {
    console.log("\nFAIL 没能通过 bridge.json.port 找到段外端口：");
    for (const problem of problems) console.log(`  - ${problem}`);
    return 1;
  }
  console.log("\nPASS 桥绑在段外时，Skill 通过 bridge.json.port 找到了它（无需命中冻结段）");
  return 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error("自测脚本自身异常：", error);
  process.exitCode = 2;
} finally {
  server.close();
  server.closeAllConnections();
  fs.rmSync(base, { recursive: true, force: true });
}
