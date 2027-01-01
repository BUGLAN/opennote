import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** `electron/temp-files.cjs`：全部用真实的临时目录和真实的进程，因为「进程还在不在」正是判据。 */
const modulePath = fileURLToPath(new URL("../../electron/temp-files.cjs", import.meta.url));
const { claimTempPath, removeAbandonedTemps, writeTempFor } = createRequire(import.meta.url)(modulePath) as {
  claimTempPath: (destination: string) => { path: string; release: () => void };
  removeAbandonedTemps: (root: string, options?: { settledAfterMs?: number }) => Promise<void>;
  writeTempFor: (temporary: string, destination: string, data: string) => Promise<boolean>;
};

const HOUR = 60 * 60 * 1000;
let base = "";
let root = "";
const children: ChildProcess[] = [];

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "opennote-temps-")));
  root = path.join(base, "笔记本");
  fs.mkdirSync(root);
});
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  vi.restoreAllMocks();
  vi.useRealTimers();
  fs.rmSync(base, { recursive: true, force: true });
});

/** 一个已经退出的进程的进程号。 */
const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;

/** 在 `dir` 里放一个 `pid` 在 `age` 毫秒之前写的临时文件，返回相对路径。`mtimeAge` 不给就和名字里的时间一致。 */
function leftover(dir: string, options: { name?: string; pid?: number; age?: number; mtimeAge?: number } = {}): string {
  const { name = "甲.md", pid = deadPid, age = HOUR * 24, mtimeAge = age } = options;
  const rel = path.join(dir, `.${name}.${pid.toString(36)}${(Date.now() - age).toString(36)}abc123.tmp`);
  put(rel, mtimeAge);
  return rel;
}
function put(rel: string, age = 0, at = root): string {
  const file = path.join(at, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "内容");
  const time = new Date(Date.now() - age);
  fs.utimesSync(file, time, time);
  return rel;
}
const files = (dir = root): string[] =>
  (fs.readdirSync(dir, { recursive: true, withFileTypes: true }))
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort();

const SETTLED = 400;
/** 放一个刚写的临时文件，清理已经看过它一遍、正等它静置。从这里起时钟是假的，由用例拨。 */
async function waitingForFresh(): Promise<{ fresh: string; done: Promise<void> }> {
  vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
  const fresh = leftover("", { age: 0 });
  const done = removeAbandonedTemps(root, { settledAfterMs: SETTLED });
  while (vi.getTimerCount() === 0) await new Promise((resolve) => setImmediate(resolve));
  return { fresh, done };
}

/** 另起一个进程，用同一个模块写到一半停住。 */
async function startHalfWrite(destination: string): Promise<{ child: ChildProcess; temp: string }> {
  const source = `const {claimTempPath}=require(${JSON.stringify(modulePath)});const t=claimTempPath(${JSON.stringify(destination)});require('fs').writeFileSync(t.path,'一半');console.log(t.path);setInterval(()=>{},1000)`;
  const child = spawn(process.execPath, ["-e", source], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  const temp = await new Promise<string>((resolve) => child.stdout!.once("data", (data) => resolve(String(data).trim())));
  return { child, temp: path.relative(root, temp) };
}

describe("写到一半应用没了，留下的临时文件", () => {
  it("进程还在时不动；被强制结束之后清掉", async () => {
    put("笔记.md");
    const { child, temp } = await startHalfWrite(path.join(root, "笔记.md"));
    await removeAbandonedTemps(root, { settledAfterMs: 0 });
    expect(files()).toEqual([temp, "笔记.md"].sort());

    const gone = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await gone;
    await removeAbandonedTemps(root, { settledAfterMs: 0 });
    expect(files()).toEqual(["笔记.md"]);
  });

  it("笔记目录、附件、历史里的都清，其他文件不动", async () => {
    const kept = ["a.md", "项目/图.png", ".opennote/history/a.md/1.md"].map((rel) => put(rel));
    leftover("");
    leftover("项目/assets", { name: "大图.png" });
    leftover(".opennote", { name: "state.json" });
    leftover(".opennote/history/a.md", { name: "1.md" });
    await removeAbandonedTemps(root);
    expect(files()).toEqual(kept.sort());
  });

  it("刚写的可能是另一台电脑在写同一个网盘文件夹：先不动，静置够了才清", async () => {
    const { fresh, done } = await waitingForFresh();
    await vi.advanceTimersByTimeAsync(SETTLED - 1);
    expect(files()).toEqual([fresh]);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(files()).toEqual([]);
  });

  it("等着的时候它又变了：那边还在写，不动", async () => {
    const { fresh, done } = await waitingForFresh();
    await vi.advanceTimersByTimeAsync(SETTLED - 1);
    fs.appendFileSync(path.join(root, fresh), "又写了一段");
    fs.utimesSync(path.join(root, fresh), new Date(), new Date());
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(files()).toEqual([fresh]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("有一个删不掉：说出来，其余的照样清", async () => {
    const stuck = leftover("只读");
    leftover("别的");
    fs.chmodSync(path.join(root, "只读"), 0o555);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await removeAbandonedTemps(root);
    } finally {
      fs.chmodSync(path.join(root, "只读"), 0o755);
    }
    expect(files()).toEqual([stuck]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("不能误删", () => {
  it("本进程正在写的：登记着就不动，写完登记撤掉", async () => {
    const claim = claimTempPath(path.join(root, "笔记.md"));
    fs.writeFileSync(claim.path, "一半");
    await removeAbandonedTemps(root, { settledAfterMs: 0 });
    expect(files()).toEqual([path.basename(claim.path)]);
    claim.release();
    await removeAbandonedTemps(root, { settledAfterMs: 0 });
    expect(files()).toEqual([]);
  });

  it("另一个还在运行的实例写了很久的", async () => {
    const other = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    children.push(other);
    const temp = leftover("", { pid: other.pid! });
    await removeAbandonedTemps(root);
    expect(files()).toEqual([temp]);
  });

  it("用户自己的文件，名字再像、放得再久也不动", async () => {
    const old = HOUR * 24 * 365;
    const kept = [
      "报告.tmp",
      ".草稿.tmp",
      ".草稿.md.backup.tmp",
      ".草稿.md.20261228120000.tmp",
      ".草稿.md.abcdefghijklmnopqr.tmp",
      ".草稿.md.opennote-zmw819r2.tmp",
    ].map((rel) => put(rel, old));
    // 格式全对，但名字里的时间和修改时间对不上：不能确定是我们写的
    kept.push(leftover("", { age: HOUR * 48, mtimeAge: HOUR * 24 }));
    // 没有开头的点、后面还有扩展名、应用从不写的目录
    const { base: like } = path.parse(leftover("样子"));
    fs.rmSync(path.join(root, "样子"), { recursive: true });
    kept.push(put(like.slice(1), HOUR * 24), put(`${like}.md`, HOUR * 24), put(path.join(".git", like), HOUR * 24));
    // 名字像临时文件的文件夹
    kept.push(put(path.join("子", like, "笔记.md"), old));
    await removeAbandonedTemps(root);
    expect(files()).toEqual(kept.sort());
  });

  it("不跟着符号链接走到笔记本外面；名字像临时文件的链接也不动", async (context) => {
    const outside = path.join(base, "外面");
    fs.mkdirSync(outside);
    const { base: like } = path.parse(leftover(""));
    fs.renameSync(path.join(root, like), path.join(outside, like));
    try {
      fs.symlinkSync(outside, path.join(root, "链接"), "junction");
      fs.symlinkSync(path.join(outside, like), path.join(root, like));
    } catch {
      context.skip("本机不能创建符号链接");
    }
    await removeAbandonedTemps(root);
    expect(files(outside)).toEqual([like]);
    expect(fs.readdirSync(root).sort()).toEqual([like, "链接"].sort());
  });
});

it("笔记本本身在符号链接后面：照样清", async (context) => {
  const link = path.join(base, "链接的笔记本");
  try {
    fs.symlinkSync(root, link, "junction");
  } catch {
    context.skip("本机不能创建符号链接");
  }
  leftover("项目");
  put("a.md");
  await removeAbandonedTemps(link);
  expect(files()).toEqual(["a.md"]);
});

describe.skipIf(process.platform === "win32")("临时文件的权限和它要顶替的文件一样", () => {
  const modeOf = (file: string): string => (fs.statSync(file).mode & 0o777).toString(8);
  /** 原文件是 `mode`，写好临时文件。 */
  async function replace(mode: number): Promise<{ temp: string; same: boolean }> {
    const destination = path.join(root, put("a.md"));
    fs.chmodSync(destination, mode);
    const temp = `${destination}.tmp`;
    return { temp, same: await writeTempFor(temp, destination, "新内容") };
  }

  // 666、777 里有 umask 会去掉的位。
  it.each([0o600, 0o640, 0o755, 0o666, 0o777, 0o444])("%o", async (mode) => {
    const { temp, same } = await replace(mode);
    expect(modeOf(temp)).toBe(mode.toString(8));
    expect(same).toBe(true);
    expect(fs.readFileSync(temp, "utf8")).toBe("新内容");
  });

  it("只有自己能读的：内容写进去之前就已经是这个权限", async () => {
    const chmod = vi.spyOn(fsp, "chmod");
    expect(modeOf((await replace(0o600)).temp)).toBe("600");
    expect(chmod).not.toHaveBeenCalled();
  });

  it("新建的文件：用系统默认的权限", async () => {
    const plain = path.join(root, put("对照.md"));
    const temp = path.join(root, "新.tmp");
    expect(await writeTempFor(temp, path.join(root, "还没有.md"), "内容")).toBe(true);
    expect(modeOf(temp)).toBe(modeOf(plain));
  });

  it("设不上：内容照样写好，并且说出来", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(fsp, "chmod").mockRejectedValue(Object.assign(new Error("EPERM"), { code: "EPERM" }));
    const { temp, same } = await replace(0o777);
    expect(same).toBe(false);
    expect(fs.readFileSync(temp, "utf8")).toBe("新内容");
  });
});
