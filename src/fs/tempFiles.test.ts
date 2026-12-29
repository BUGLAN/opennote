import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeLocks } from "../sync/tabLockTestHarness";
import { createHandleBackend } from "./handleBackend";
import { MemoryFileSystem } from "./testing/memoryHandles";
import type { BackendKind, FileSystemBackend } from "./types";

const HOUR = 60 * 60 * 1000;

/** 换成一个刚启动的浏览器：之前的页面都没了，它们占的锁也就没了。 */
function restartBrowser(): void {
  vi.stubGlobal("navigator", { locks: fakeLocks() });
}

/** 读到第 `at` 次时卡住的内容：1 = 正在写临时文件，2 = 临时文件写好了、正在覆盖目标。 */
class StuckBlob extends Blob {
  private reads = 0;
  release!: () => void;
  private readonly gate = new Promise<void>((resolve) => (this.release = resolve));
  constructor(text: string, private readonly at: number) {
    super([text]);
  }
  override async arrayBuffer(): Promise<ArrayBuffer> {
    this.reads += 1;
    if (this.reads === this.at) await this.gate;
    return super.arrayBuffer();
  }
}

const temps = (disk: MemoryFileSystem): string[] => disk.paths("file").filter((path) => path.endsWith(".tmp"));

/** 写到一半停住，返回留在磁盘上的临时文件。 */
async function writeHalfway(disk: MemoryFileSystem, backend: FileSystemBackend, path: string, at = 1) {
  const before = new Set(temps(disk));
  const data = new StuckBlob("新内容", at);
  const events = disk.events.length;
  const done = backend.writeBytes(path, data);
  await vi.waitFor(() => expect(disk.events.slice(events).filter((event) => event.startsWith("write:"))).toHaveLength(at));
  const temp = temps(disk).find((entry) => !before.has(entry))!;
  expect(temp).toBeDefined();
  return { temp, finish: () => (data.release(), done) };
}

/** 重新打开同一个笔记本。 */
const reopen = (disk: MemoryFileSystem, kind: BackendKind): FileSystemBackend => createHandleBackend(disk.root, kind);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  restartBrowser();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("上次没写完留下的临时文件", () => {
  it.each([1, 2])("浏览器笔记本：页面在第 %i 次写的途中没了，重新打开就清掉，别的文件不动", async (at) => {
    const disk = new MemoryFileSystem();
    disk.seedFile("项目/笔记.md", "旧内容");
    disk.seedFile("项目/assets/图.png", "旧图");
    disk.seedFile(".opennote/history/笔记.md/1.md", "旧版本");
    const files = disk.paths();
    const before = reopen(disk, "opfs");
    for (const path of ["项目/笔记.md", "项目/assets/图.png", ".opennote/history/笔记.md/1.md"]) await writeHalfway(disk, before, path, at);
    expect(temps(disk)).toHaveLength(3);

    restartBrowser();
    await reopen(disk, "opfs").removeAbandonedTemps!();
    expect(disk.paths()).toEqual(files);
  });

  it("本机文件夹：可能是另一个浏览器正在写，过了十分钟没动静才清", async () => {
    const disk = new MemoryFileSystem();
    disk.seedFile("笔记.md", "旧内容");
    const { temp } = await writeHalfway(disk, reopen(disk, "fsa"), "笔记.md");

    restartBrowser();
    await reopen(disk, "fsa").removeAbandonedTemps!();
    expect(temps(disk)).toEqual([temp]);

    vi.setSystemTime(Date.now() + HOUR);
    await reopen(disk, "fsa").removeAbandonedTemps!();
    expect(disk.paths()).toEqual(["笔记.md"]);
  });

  it.each(["opfs", "fsa"] as const)("%s：以前的版本留下的也清；刚写的可能是还没刷新的旧标签页，先不动", async (kind) => {
    const disk = new MemoryFileSystem();
    disk.seedFile(".旧的.md.opennote-zmw819r2.tmp", "");
    vi.setSystemTime(Date.now() + HOUR);
    disk.seedFile(".刚写的.md.opennote-q1zlr5vd.tmp", "");
    await reopen(disk, kind).removeAbandonedTemps!();
    expect(disk.paths()).toEqual([".刚写的.md.opennote-q1zlr5vd.tmp"]);
  });

  it("有一个删不掉：说出来，其余的照样清", async () => {
    const disk = new MemoryFileSystem();
    disk.seedFile("甲/.a.md.opennote-zmw819r2.tmp", "");
    disk.seedFile("乙/.b.md.opennote-q1zlr5vd.tmp", "");
    vi.setSystemTime(Date.now() + HOUR);
    const removeTree = disk.removeTree.bind(disk);
    disk.removeTree = (path) => {
      if (path.includes(".a.md")) throw new DOMException("locked", "NoModificationAllowedError");
      removeTree(path);
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await reopen(disk, "opfs").removeAbandonedTemps!();
    expect(temps(disk)).toEqual(["甲/.a.md.opennote-zmw819r2.tmp"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]).toContain("甲/.a.md.opennote-zmw819r2.tmp");
  });
});

describe("不能误删", () => {
  it.each([
    ["opfs", 1],
    ["opfs", 2],
    ["fsa", 1],
    ["fsa", 2],
  ] as const)("%s：另一个标签页写了很久还没写完（第 %i 次写），不动它，它照样写完", async (kind, at) => {
    const disk = new MemoryFileSystem();
    disk.seedFile("笔记.md", "旧内容");
    const other = await writeHalfway(disk, reopen(disk, kind), "笔记.md", at);
    vi.setSystemTime(Date.now() + HOUR);

    await reopen(disk, kind).removeAbandonedTemps!();
    expect(temps(disk)).toEqual([other.temp]);

    await other.finish();
    expect(disk.readText("笔记.md")).toBe("新内容");
    expect(disk.paths()).toEqual(["笔记.md"]);
  });

  it.each(["opfs", "fsa"] as const)("%s：用户自己的文件，名字再像、放得再久也不动", async (kind) => {
    const disk = new MemoryFileSystem();
    for (const path of [
      "报告.tmp",
      ".草稿.tmp",
      ".草稿.opennote-notebook.tmp",
      ".草稿.opennote-2026.tmp",
      ".草稿.opennote-0123456789abc.tmp",
      ".草稿.opennote-上次留下的.tmp",
      ".草稿.opennote-zmw819r2.tmp.md",
      "草稿.opennote-zmw819r2.tmp",
      ".opennote-zmw819r2.tmp",
      ".草稿.md.k3x9f2.tmp",
      ".git/.index.opennote-zmw819r2.tmp",
    ]) {
      disk.seedFile(path, "用户写的");
    }
    disk.seedFile(".资料.opennote-zmw819r2.tmp/笔记.md", "名字像临时文件的文件夹");
    const files = disk.paths();
    vi.setSystemTime(Date.now() + 1000 * HOUR);
    await reopen(disk, kind).removeAbandonedTemps!();
    expect(disk.paths()).toEqual(files);
  });
});

describe("登记不了「正在写」时", () => {
  it.each([
    ["浏览器没有 Web Locks", undefined],
    ["锁出错", { request: () => Promise.reject(new DOMException("closing", "InvalidStateError")) }],
  ])("%s：照样保存；留下的临时文件过了十分钟才清", async (_, locks) => {
    vi.stubGlobal("navigator", { locks });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const disk = new MemoryFileSystem();
    const backend = reopen(disk, "opfs");
    await backend.writeText("笔记.md", "内容");
    expect(disk.paths()).toEqual(["笔记.md"]);

    const { temp } = await writeHalfway(disk, backend, "笔记.md");
    restartBrowser();
    await reopen(disk, "opfs").removeAbandonedTemps!();
    expect(temps(disk)).toEqual([temp]);
    vi.setSystemTime(Date.now() + HOUR);
    await reopen(disk, "opfs").removeAbandonedTemps!();
    expect(disk.paths()).toEqual(["笔记.md"]);
  });
});
