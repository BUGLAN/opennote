/**
 * 状态栏同步位的用例（`statusBar.ts`）。
 *
 * 这一组钉的是**「什么时候闭嘴」**：同步正常时不占位，只有
 * 「正在跑 / 要你动手 / 出问题」才说话。
 *
 * 以前它永远返回一句话（「同步 · 已同步」），于是底栏常驻一条**永远为真**的播报 ——
 * 没有信息量，还让真正的异常淹没在噪音里。
 */
import { describe, expect, it } from "vitest";
import { syncStatusBarInfo } from "./statusBar";
import type { SyncUiState } from "./appSync";

function state(patch: Partial<SyncUiState>): SyncUiState {
  return {
    phase: "attached",
    reason: null,
    status: null,
    last: null,
    logs: [],
    ...patch,
  };
}

const idle = { phase: "idle" as const, lastSyncedAt: 1, conflicts: 0 };

describe("状态栏同步位", () => {
  it("没有打开笔记本 ⇒ 不显示", () => {
    expect(syncStatusBarInfo(state({}), false)).toBeNull();
  });

  it("★ 一切正常 ⇒ **null**（不占位、不播报「已同步」）", () => {
    const info = syncStatusBarInfo(state({ status: idle }), true);
    expect(info).toBeNull();
  });

  it("没开同步 ⇒ 也不显示（关着的同步是一个普通笔记本，不是异常）", () => {
    expect(syncStatusBarInfo(state({ reason: "disabled" }), true)).toBeNull();
  });

  it("★ 正在同步 ⇒ busy，但**不写字**（写字会撑宽按钮组、底栏重排）", () => {
    const info = syncStatusBarInfo(
      state({ status: { phase: "syncing", startedAt: 1, progress: { done: 12, total: 558 } } }),
      true,
    );
    expect(info?.tone).toBe("busy");
    expect(info?.label).toBeNull();
    // 进度没有丢：退到悬浮说明里，悬停仍能看到「12 / 558」。
    expect(info?.title).toBe("正在同步：12 / 558 个文件");
  });

  it("还在规划（没有总数）⇒ 只转图标，说明里不编造进度", () => {
    const info = syncStatusBarInfo(state({ status: { phase: "syncing", startedAt: 1, progress: null } }), true);
    expect(info?.tone).toBe("busy");
    expect(info?.label).toBeNull();
    expect(info?.title).toBe("正在同步…");
  });

  it("正在接上 ⇒ 同样是 busy 且不写字（接上的一瞬间不该让底栏变宽）", () => {
    const info = syncStatusBarInfo(state({ phase: "attaching", status: null }), true);
    expect(info?.tone).toBe("busy");
    expect(info?.label).toBeNull();
  });

  it("有冲突 ⇒ warn，并且写清「只有你能解决」", () => {
    const info = syncStatusBarInfo(state({ status: { phase: "idle", lastSyncedAt: 1, conflicts: 3 } }), true);
    expect(info?.tone).toBe("warn");
    expect(info?.label).toBe("3 篇待处理");
  });

  it("删除被暂缓 ⇒ warn（不然用户只觉得「我删的又回来了」）", () => {
    const info = syncStatusBarInfo(
      state({
        status: idle,
        last: {
          at: 1,
          pushed: 0,
          pulled: 0,
          deleted: 0,
          remoteDeleted: 0,
          conflicts: [],
          unknownDids: 0,
          suspendedDeletes: 2,
          treeTruncated: false,
        },
      }),
      true,
    );
    expect(info?.label).toBe("2 条删除已暂缓");
  });

  it("删除保护拦下的删除 ⇒ warn「N 篇删除待确认」，点进去能处理", () => {
    const info = syncStatusBarInfo(state({ status: idle, pendingDeletions: [{ side: "push", path: "a.md" }, { side: "pull", path: "b.md" }] }), true);
    expect(info).toMatchObject({ tone: "warn", label: "2 篇删除待确认" });
    expect(syncStatusBarInfo(state({ status: idle, pendingDeletions: [] }), true)).toBeNull();
  });

  it("开着同步但没登录 ⇒ warn；登录失效 / 账号停用 ⇒ error（只有用户自己能解决）", () => {
    expect(syncStatusBarInfo(state({ reason: "signed-out" }), true)?.label).toBe("未登录同步");
    expect(syncStatusBarInfo(state({ status: idle }), true, { needsSignIn: true, disabled: false })).toMatchObject({ tone: "error", label: "需要重新登录" });
    expect(syncStatusBarInfo(state({ status: { phase: "signed-out", lastSyncedAt: 1 } }), true)?.label).toBe("需要重新登录");
    expect(syncStatusBarInfo(state({ status: idle }), true, { needsSignIn: false, disabled: true })?.label).toBe("账号已被停用");
  });

  it("要重新接入的两种情况都说得清是哪一种，而不是「同步失败」", () => {
    expect(syncStatusBarInfo(state({ status: { phase: "notebook-gone", lastSyncedAt: 1 } }), true)).toMatchObject({ tone: "error", label: "云端笔记本已不存在" });
    expect(syncStatusBarInfo(state({ reason: "other-account" }), true)).toMatchObject({ tone: "warn", label: "同步账号不一致" });
  });

  it("另一个标签页在同步这个笔记本 ⇒ 说出来，并说清关掉那边后这里会接手（issue #3）", () => {
    const info = syncStatusBarInfo(state({ reason: "other-tab" }), true);
    expect(info).toMatchObject({ tone: "warn", label: "在另一个标签页同步" });
    expect(info?.title).toContain("自动接手");
    // 有冲突时先说冲突：在这个标签页里也能处理。
    const last = { conflicts: [{ path: "a.md", kind: "both-modified" }] } as SyncUiState["last"];
    expect(syncStatusBarInfo(state({ reason: "other-tab", last }), true)?.label).toBe("1 篇待处理");
  });

  it("根 .gitignore 读取 / 解析失败 ⇒ error（不能把同步范围静默放大）", () => {
    expect(syncStatusBarInfo(state({ reason: "gitignore-unreadable" }), true)).toMatchObject({
      tone: "error",
      label: "忽略规则不可读",
    });
    expect(syncStatusBarInfo(state({ reason: "gitignore-invalid" }), true)).toMatchObject({
      tone: "error",
      label: "忽略规则无效",
    });
  });

  it("加密笔记本还没解锁 ⇒ warn「待解锁」", () => {
    expect(syncStatusBarInfo(state({ reason: "locked" }), true)).toMatchObject({ tone: "warn", label: "待解锁" });
  });

  it("离线 / 失败 ⇒ 都要说话（沉默会被读成「同步好了」）", () => {
    expect(syncStatusBarInfo(state({ status: { phase: "offline", error: "断网", lastSyncedAt: null } }), true)?.tone).toBe("warn");
    expect(syncStatusBarInfo(state({ status: { phase: "error", error: "500", code: "unknown", lastSyncedAt: null } }), true)?.tone).toBe("error");
  });
});

describe("★ H3 · 本地扫描没扫全也要说出来", () => {
  it("scanIncomplete ⇒ warn（否则「我删了但远端没变」看起来像同步坏了）", () => {
    const info = syncStatusBarInfo(
      state({
        status: idle,
        last: {
          at: 1,
          pushed: 0,
          pulled: 0,
          deleted: 0,
          remoteDeleted: 0,
          conflicts: [],
          unknownDids: 0,
          suspendedDeletes: 0,
          treeTruncated: false,
          scanIncomplete: true,
          suspendedPushDeletes: 2,
        },
      }),
      true,
    );
    expect(info?.tone).toBe("warn");
    expect(info?.label).toBe("本地目录没读全");
  });
});
