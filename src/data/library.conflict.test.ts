/**
 * 「只报不猜」在库层的那一半：未落盘的内容撞上磁盘新版时，该不该交给同步。
 *
 * | 处境 | 期望 |
 * | --- | --- |
 * | **没开同步** | 磁盘赢（D3）：进前像、采纳磁盘 |
 * | **开着同步** | 编辑器内容不动，交给同步层登记的处理函数（它把两版记进账本） |
 *
 * 账本、远端、界面那一半在 `src/sync/appSync.unsavedEdit.test.ts`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRecord } from "./workspaces";
import { createHarness, drainTimers, expectNoConflictArtifacts, settleUntil } from "./libraryTestHarness";

const harness = createHarness();
const { backends, records } = harness;

vi.mock("./workspaces", () => ({
  activeWorkspaceRecord: () => null,
  resolveBackend: async (record: WorkspaceRecord) => backends.get(record.id),
  setActiveWorkspace: () => undefined,
}));

import { applyExternalPaths, closeWorkspace, flushAll, getLibrary, openWorkspace, updateNoteContent } from "./library";
import { setUnsavedEditKeeper, type KeepOutcome, type UnsavedEdit } from "../sync/mode";
import { patchUi } from "./ui";

type Sides = Awaited<ReturnType<UnsavedEdit["compare"]>>;

/** 开着同步：登记一个只记下「撞上了什么」、再把编辑器那一版写下去的处理函数。 */
function syncOn(before: () => Promise<KeepOutcome | null> = async () => null): { path: string; sides: Sides }[] {
  const seen: { path: string; sides: Sides }[] = [];
  setUnsavedEditKeeper(async (edit) => {
    const early = await before();
    if (early !== null) return early;
    const sides = await edit.compare();
    seen.push({ path: edit.path, sides });
    if (sides === null) return "settled";
    await edit.write(sides.content);
    return "kept";
  });
  return seen;
}

beforeEach(async () => {
  harness.reset();
  setUnsavedEditKeeper(null);
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  patchUi({ autoSave: "afterDelay", autoSaveDelay: 450 });
  await closeWorkspace().catch(() => undefined);
});

afterEach(() => {
  setUnsavedEditKeeper(null);
});

describe("没开同步 ⇒ 行为与今天逐字节相同（磁盘赢 D3）", () => {
  it("dirty 笔记被外部改动：采纳磁盘、留前像", async () => {
    /*
     * ⚠️ 这条用例**刻意不走 watcher**（`bridge.emit` + 重扫），而是直接压
     * `flushAll()` → `flushNote()` —— 也就是「发现磁盘变了 → 读盘 → 判定」那条**真**路径。
     *
     * 为什么改写：原来的写法是「`backend.seed()` 然后 `emit()`」，但链路上有**两个各自的
     * 去抖** —— 自动保存 450ms、watcher 重扫 500ms。于是「外部写入在 emit 之前就摆好」
     * 落进一个竞态：谁先跑决定了笔记那一刻是 dirty 还是 clean，
     * 同一段代码在整套跑时会偶发走另一条分支（实测 1/5 概率红）。
     * 靠调 `advanceTimersByTime` 的数值去凑是治不好的 —— 机器一忙就变。
     *
     * 现在：`autoSave` 设成 `onFocusChange`（**不排**自动保存定时器），
     * 且**不** `emit`，所以没有任何东西在跟我们抢时序；落盘只由这一句显式 `flushAll()` 触发。
     */
    const backend = harness.scenario("A", (b) => b.seed("a.md", "# 磁盘旧内容"));
    await openWorkspace(records.get("A")!, { silent: true });
    patchUi({ autoSave: "onFocusChange" });

    updateNoteContent("a.md", "# 我没保存的编辑");
    // 外部写入：刻意换个**长度不同**的内容 ⇒ stat 的 size 变 ⇒ `flushNote` 一定会去读盘。
    backend.seed("a.md", "# 外部新版本");

    await flushAll();

    expect(getLibrary().notes["a.md"]?.content).toBe("# 外部新版本");
    // 本地那一版仍然留得住（隐藏前像），只是这一次**不需要用户裁决**。
    const preimages = backend.paths().filter((path) => path.includes("-before-disk"));
    expect(preimages).toHaveLength(1);
    expect(backend.text(preimages[0])).toBe("# 我没保存的编辑");
    expectNoConflictArtifacts(backend);
  });
});

describe("开着同步 ⇒ 只报不猜（红线 5）", () => {
  it("dirty 笔记被外部改动：编辑器内容不变并写进磁盘，两版都交给同步", async () => {
    const seen = syncOn();
    const backend = harness.scenario("A", (b) => b.seed("a.md", "# 磁盘旧内容"));
    await openWorkspace(records.get("A")!, { silent: true });
    // 同上：不走 watcher、不排自动保存定时器（见上一条用例的说明）。
    patchUi({ autoSave: "onFocusChange" });

    updateNoteContent("a.md", "# 我没保存的编辑");
    backend.seed("a.md", "# 远端新版本");
    await flushAll();

    expect(seen).toEqual([{ path: "a.md", sides: { content: "# 我没保存的编辑", disk: "# 远端新版本" } }]);
    expect(getLibrary().notes["a.md"]?.content).toBe("# 我没保存的编辑");
    expect(backend.text("a.md")).toBe("# 我没保存的编辑");
    expect(getLibrary().dirty).toEqual({});
    // 也绝不能凭空造 `.conflict-*.md`（那是 0.9.x 的旧病）。
    expectNoConflictArtifacts(backend);
  });

  it("干净笔记被外部改动：本地没有改动可争 ⇒ 不是冲突", async () => {
    const seen = syncOn();
    const bridge = harness.installBridge();
    const backend = harness.scenario("A", (b) => b.seed("a.md", "# 旧版本"));
    await openWorkspace(records.get("A")!, { silent: true });

    backend.seed("a.md", "# 远端新版本");
    bridge.emit(harness.rootOf("A"));
    await settleUntil(() => getLibrary().notes["a.md"]?.content === "# 远端新版本");

    expect(getLibrary().notes["a.md"]?.content).toBe("# 远端新版本");
    expect(seen).toEqual([]);
  });

  it("两边都改但**内容相同** ⇒ 判为已同步，不算冲突（false conflict）", async () => {
    const seen = syncOn();
    const bridge = harness.installBridge();
    const backend = harness.scenario("A", (b) => b.seed("a.md", "# 起点"));
    await openWorkspace(records.get("A")!, { silent: true });

    /*
     * 本地敲成 A，远端也恰好是 A。
     *
     * ⚠️ 远端那一份**必须逐字节等价于本地那一版**：`updateNoteContent` 会把入库的正文做
     * EOL 归一（`normalizeEol`），所以 `"# 撞车了\r\n"` 归一后是 `"# 撞车了\n"`，
     * 与 `"# 撞车了"` **不是**同一份内容 —— 那是真的不同（多了一个换行），该报冲突。
     * 这一条踩过一次：早先的用例把「行尾不同」误当成 false conflict，断言写错了方向。
     */
    updateNoteContent("a.md", "# 撞车了");
    backend.seed("a.md", "# 撞车了");
    bridge.emit(harness.rootOf("A"));
    await settleUntil(() => getLibrary().notes["a.md"]?.content === "# 撞车了");

    expect(seen).toEqual([]);
    expect(getLibrary().notes["a.md"]?.content).toBe("# 撞车了");
  });

  it("行尾形态不同**但归一后不同** ⇒ 仍然是冲突（别把 false conflict 放宽成「差不多就算」）", async () => {
    /*
     * ⚠️ 这条用例**刻意不走 watcher**（`bridge.emit` + 重扫）。
     *
     * 它原来的写法是「先 emit 再等重扫」，但那条链路上有两个各自的去抖
     * （自动保存 450ms、watcher 重扫 500ms），而**外部写入与本地编辑谁先被处理**
     * 取决于推进节奏：一旦自动保存先落盘、笔记变干净，重扫读到的是**我们自己刚写的**
     * 内容 —— 于是根本不产生冲突。那条用例因此 1/5 概率红（只在整套跑时现形）。
     *
     * 现在直接压**真正的判定入口**：`flushNote` 发现磁盘 stat 变了 → 读盘 →
     * `reconcileExternalChange`。这条路径没有去抖、没有竞态，测的就是判定本身。
     */
    const seen = syncOn();
    const backend = harness.scenario("A", (b) => b.seed("a.md", "# 起点"));
    await openWorkspace(records.get("A")!, { silent: true });
    // 不排自动保存定时器（`onFocusChange` 档），落盘只由我们显式 flush 触发。
    patchUi({ autoSave: "onFocusChange" });

    updateNoteContent("a.md", "# 撞车了");
    // 外部写入**比本地那一版长 2 字节**（CRLF）：stat 一定变，`flushNote` 会去读盘。
    backend.seed("a.md", "# 撞车了\r\n");

    await flushAll();

    expect(seen).toEqual([{ path: "a.md", sides: { content: "# 撞车了", disk: "# 撞车了\n" } }]);
  });

  it("关掉同步之后，同一场景不再交给它：回到磁盘赢", async () => {
    // 与上面两条一样：不走 watcher，直接压 `flushAll()` → `flushNote()` → 判定。
    const seen = syncOn();
    const backend = harness.scenario("A", (b) => b.seed("a.md", "# 起点"));
    await openWorkspace(records.get("A")!, { silent: true });
    patchUi({ autoSave: "onFocusChange" });

    updateNoteContent("a.md", "# 本地改的");
    backend.seed("a.md", "# 远端改的");
    await flushAll();
    expect(seen).toHaveLength(1);

    setUnsavedEditKeeper(null);
    updateNoteContent("a.md", "# 又一次本地改动");
    backend.seed("a.md", "# 又一次远端改动");
    await flushAll();
    expect(getLibrary().notes["a.md"]?.content).toBe("# 又一次远端改动");
    await drainTimers({ maxMs: 2000 });
    expect(seen).toHaveLength(1);
  });

  it("这一篇不归同步管（被忽略的路径）⇒ 仍是磁盘赢，并留前像", async () => {
    syncOn(async () => "disk-wins");
    const backend = harness.scenario("A", (b) => b.seed("a.md", "# 起点"));
    await openWorkspace(records.get("A")!, { silent: true });
    patchUi({ autoSave: "onFocusChange" });

    updateNoteContent("a.md", "# 本地改的");
    backend.seed("a.md", "# 外部改的");
    await flushAll();
    expect(getLibrary().notes["a.md"]?.content).toBe("# 外部改的");
    expect(backend.paths().filter((path) => path.includes("-before-disk")).map((path) => backend.text(path))).toEqual(["# 本地改的"]);
  });

  it("要等正在跑的一轮同步 ⇒ 期间接着打的字也算进去，重复的保存只处理一次", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const seen = syncOn(async () => {
      await gate;
      return null;
    });
    const backend = harness.scenario("A", (b) => b.seed("a.md", "# 起点"));
    await openWorkspace(records.get("A")!, { silent: true });
    patchUi({ autoSave: "onFocusChange" });

    updateNoteContent("a.md", "# 本地改的");
    backend.seed("a.md", "# 远端改的");
    const first = flushAll();
    await drainTimers({ maxMs: 500 });
    updateNoteContent("a.md", "# 本地改的，等的时候又写了一句");
    const second = applyExternalPaths(["a.md"]);
    await drainTimers({ maxMs: 500 });
    release();
    await Promise.all([first, second]);

    expect(seen).toEqual([{ path: "a.md", sides: { content: "# 本地改的，等的时候又写了一句", disk: "# 远端改的" } }]);
    expect(backend.text("a.md")).toBe("# 本地改的，等的时候又写了一句");
    expect(getLibrary().dirty).toEqual({});
  });
});
