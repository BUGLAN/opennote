/**
 * 同步调度的用例。
 *
 * 两组最要紧的断言：
 *
 * 1. **单飞**：多个触发源撞在一起时只跑一次（+ 一次合并的补跑），
 *    而不是并发跑两次 —— 并发同步会让两边都以为自己是第一个写的人。
 * 2. **「需要重新登录」是独立状态**，不是「错误」的一种。归进错误会让用户去查网络。
 */
import { describe, expect, it, vi } from "vitest";
import { createSyncRunner, describeSyncStatus, statusForError, type SyncStatus } from "./runner";
import { SyncApiError } from "./syncApi";
import { SyncRoundError } from "./itemFailures";
import { LedgerSealedError } from "./ledgerWriter";
import { SyncProviderError } from "./provider-types";
import type { SyncOnceResult } from "./engine";

/** 让微任务队列跑一轮（等 IIFE 走到下一个 `await`）。 */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** 造一个最小的 `SyncOnceResult`（只填用例关心的字段）。 */
function result(overrides: Partial<SyncOnceResult> = {}): SyncOnceResult {
  return {
    pushed: 0,
    remoteDeleted: 0,
    pulled: 0,
    pushConflicts: [],
    conflicts: [],
    deleted: 0,
    suspendedDeletes: [],
    blockedDeletes: 0,
    deletionGuardMessage: null,
    resync: false,
    appliedPaths: [],
    unknownDids: [],
    ...overrides,
  } as SyncOnceResult;
}

/** 一个可以手动放行的 `syncOnce` 桩（用来制造「并发撞上」）。 */
function controllable() {
  let release: (() => void) | null = null;
  let calls = 0;
  const gate = () => new Promise<void>((resolve) => (release = resolve));
  let currentGate: Promise<void> | null = null;
  return {
    get calls() {
      return calls;
    },
    open() {
      release?.();
      release = null;
    },
    /** 每次调用都等一个闸门（用例自己决定什么时候放行）。 */
    syncOnce: async (): Promise<SyncOnceResult> => {
      calls += 1;
      currentGate = gate();
      await currentGate;
      return result();
    },
    get pending() {
      return currentGate !== null && release !== null;
    },
  };
}

/* ============================================================================
   ★ 单飞
   ============================================================================ */

describe("★ 单飞：多个触发源撞在一起时只跑一次", () => {
  it("★ 并发 `request()` **不会并发跑两次**：第一次 + 一次合并的补跑", async () => {
    /*
     * ⚠️ 我第一版这条断言写成「`syncOnce` 只被调一次」，**那是错的** ——
     * 正确的单飞语义是「进行中时合并 + **跑完补一次**」（trailing single-flight）：
     * 那三次请求是在第一次同步**进行中**到达的，而第一次同步可能开始于
     * 它们所代表的变更之前，所以补跑一次才是「不丢更新」。
     *
     * 我第一版还漏了放行第二次的闸门，于是用例挂到超时 ——
     * 超时掩盖了「断言写错」这件事（看起来像实现卡住了）。
     */
    const stub = controllable();
    const runner = createSyncRunner({ syncOnce: stub.syncOnce });

    const first = runner.request("manual");
    const second = runner.request("signal");
    const third = runner.request("focus");
    // 合并掉的那两次**立刻**返回 null（调用方只需要「同步过了」这个事实）。
    await expect(second).resolves.toBeNull();
    await expect(third).resolves.toBeNull();
    expect(stub.calls).toBe(1);

    stub.open(); // 放行第 1 次
    await settle();
    // 补跑一次 —— 但**只补一次**（三次请求不会变成三次补跑）。
    expect(stub.calls).toBe(2);
    stub.open(); // 放行补跑那次
    await expect(first).resolves.not.toBeNull();
    expect(stub.calls).toBe(2);
  });

  it("补跑只发生一次（排队 10 次请求不会变成 10 次同步）", async () => {
    const stub = controllable();
    const runner = createSyncRunner({ syncOnce: stub.syncOnce });

    const first = runner.request("manual");
    for (let index = 0; index < 10; index += 1) void runner.request("signal");
    stub.open();
    await settle();
    expect(stub.calls).toBe(2);
    stub.open();
    await first;
    await settle();
    // 补跑跑完之后**没有**第三次。
    expect(stub.calls).toBe(2);
  });

  it("跑完之后可以再跑（单飞不是「只跑一次」）", async () => {
    let calls = 0;
    const runner = createSyncRunner({
      syncOnce: async () => {
        calls += 1;
        return result();
      },
    });
    await runner.request("manual");
    await runner.request("manual");
    expect(calls).toBe(2);
  });
});

/* ============================================================================
   状态
   ============================================================================ */

describe("§5.3 · `StatusBar` 要的那几个状态", () => {
  it("初始 `idle`，跑完带 `lastSyncedAt` 与冲突数", async () => {
    const seen: SyncStatus[] = [];
    const runner = createSyncRunner({
      syncOnce: async () => result({ conflicts: [{ path: "a.md", kind: "both-modified", localId: "1", remoteId: "2" }] }),
      onStatus: (status) => void seen.push(status),
      now: () => 1000,
    });

    expect(runner.status()).toEqual({ phase: "idle", lastSyncedAt: null, conflicts: 0 });
    await runner.request("manual");

    expect(seen.map((status) => status.phase)).toEqual(["syncing", "idle"]);
    expect(runner.status()).toEqual({ phase: "idle", lastSyncedAt: 1000, conflicts: 1 });
  });

  it("★ **401 ⇒ `signed-out`**（独立状态，不是 error）—— §1.5 代价 2", async () => {
    const runner = createSyncRunner({
      syncOnce: async () => {
        throw new SyncProviderError("signed-out", "令牌无效", 401);
      },
    });
    await runner.request("manual");
    expect(runner.status().phase).toBe("signed-out");
  });

  it("网络错误 ⇒ `offline`（「等等就好」与「服务端 500」对用户是两件事）", async () => {
    const runner = createSyncRunner({
      syncOnce: async () => {
        throw new SyncProviderError("network", "连不上同步服务", null);
      },
    });
    await runner.request("manual");
    expect(runner.status().phase).toBe("offline");
  });

  it("其它错误 ⇒ `error` 且带机器可读的 `code`（UI 依赖 code，不依赖文案）", async () => {
    const runner = createSyncRunner({
      syncOnce: async () => {
        throw new SyncProviderError("quota", "配额满了", 413);
      },
    });
    await runner.request("manual");
    expect(runner.status()).toMatchObject({ phase: "error", code: "quota" });
  });

  it("失败**不清掉** `lastSyncedAt`（用户仍需要知道「上次成功是什么时候」）", async () => {
    let shouldFail = false;
    const runner = createSyncRunner({
      now: () => 5000,
      syncOnce: async () => {
        if (shouldFail) throw new SyncProviderError("network", "断网", null);
        return result();
      },
    });
    await runner.request("manual");
    shouldFail = true;
    await runner.request("manual");
    expect(runner.status()).toMatchObject({ phase: "offline", lastSyncedAt: 5000 });
  });

  it("云端笔记本已不存在是独立状态；普通的 404 仍是错误", () => {
    expect(statusForError(new SyncProviderError("notebook-gone", "云端笔记本已不存在", 404), 5)).toEqual({ phase: "notebook-gone", lastSyncedAt: 5 });
    expect(statusForError(new SyncProviderError("not-found", "没有", 404), 5)).toMatchObject({ phase: "error", code: "not-found" });
  });

  it("非 `SyncProviderError` 的异常也能翻成状态（不把异常漏给 UI）", () => {
    expect(statusForError(new Error("别的什么东西"), null)).toMatchObject({ phase: "error", code: "unknown" });
    expect(statusForError("字符串异常", null)).toMatchObject({ phase: "error", code: "unknown" });
    // 账本写不进去是真失败；封口（会话让位了）有自己的 code，`appSync` 靠它区分。
    expect(statusForError(new SyncRoundError(new Error("ENOSPC")), null)).toMatchObject({ phase: "error", error: "ENOSPC", code: "unknown" });
    expect(statusForError(new SyncRoundError(new LedgerSealedError()), null)).toMatchObject({ phase: "error", code: "ledger-sealed" });
  });

  it("账号类接口的错误（接入阶段）分类相同：连不上 ⇒ 离线，401 / 停用各成一态，其余照原话报", () => {
    expect(statusForError(new SyncApiError(0, "连不上 x", "network"), null)).toMatchObject({ phase: "offline", error: "连不上 x" });
    expect(statusForError(new SyncApiError(401, "登录已失效", "http"), null).phase).toBe("signed-out");
    expect(statusForError(new SyncApiError(403, "账号已停用", "disabled"), null).phase).toBe("disabled");
    expect(statusForError(new SyncApiError(500, "同步服务出错了", "server"), null)).toMatchObject({ phase: "error", error: "同步服务出错了", code: "server" });
  });
});

/* ============================================================================
   §5.4 第 2 条 · 按路径刷新
   ============================================================================ */

describe("§5.4 第 2 条 · 拉取落地之后**按路径**刷新", () => {
  it("有落地时把**具体路径**交给上层（不是 `rescanWorkspace` 那种 O(库) 的做法）", async () => {
    const applied: string[][] = [];
    const runner = createSyncRunner({
      syncOnce: async () => result({ appliedPaths: ["a.md", "notes/b.md"] }),
      onApplied: (paths) => void applied.push(paths),
    });
    await runner.request("manual");
    expect(applied).toEqual([["a.md", "notes/b.md"]]);
  });

  it("没有落地时**不调**（空数组也调一次会让上层白跑一轮索引重建）", async () => {
    const applied: string[][] = [];
    const runner = createSyncRunner({ syncOnce: async () => result(), onApplied: (paths) => void applied.push(paths) });
    await runner.request("manual");
    expect(applied).toEqual([]);
  });
});

describe("带条件的请求（远端信号）", () => {
  it("空闲时先问一次：没必要就不跑", async () => {
    let calls = 0;
    const runner = createSyncRunner({ syncOnce: async () => ((calls += 1), result()) });
    await runner.request("signal", () => false);
    expect(calls).toBe(0);
    await runner.request("signal", () => true);
    expect(calls).toBe(1);
  });

  it.each([
    { needed: false, rounds: 1 },
    { needed: true, rounds: 2 },
  ])("正在同步时来的，等这一轮跑完才问（needed: $needed ⇒ 共 $rounds 轮）", async ({ needed, rounds }) => {
    const stub = controllable();
    const runner = createSyncRunner({ syncOnce: stub.syncOnce });
    const first = runner.request("local-write");
    let asked = 0;
    await runner.request("signal", () => ((asked += 1), needed));
    expect(asked).toBe(0);

    stub.open();
    await settle();
    expect(asked).toBe(1);
    stub.open();
    await first;
    expect(stub.calls).toBe(rounds);
  });

  it("同一轮里还有别的请求（用户又保存了）⇒ 照样补跑", async () => {
    const stub = controllable();
    const runner = createSyncRunner({ syncOnce: stub.syncOnce });
    const first = runner.request("local-write");
    await runner.request("signal", () => false);
    await runner.request("local-write");
    stub.open();
    await settle();
    stub.open();
    await first;
    expect(stub.calls).toBe(2);
  });
});

describe("检查点提交失败", () => {
  it("先刷新界面、写账本，再显示同步出错；可重试的照常排重试", async () => {
    const events: string[] = [];
    const retries: number[] = [];
    const runner = createSyncRunner({
      syncOnce: async () => result({ appliedPaths: ["a.md"], checkpoint: null, checkpointError: new SyncProviderError("server", "检查点写不进去", 500) }),
      onApplied: () => void events.push("applied"),
      onSynced: () => void events.push("synced"),
      onStatus: (status) => void events.push(status.phase),
      setTimeoutFn: (_fn, ms) => retries.push(ms),
      clearTimeoutFn: () => undefined,
    });
    expect(await runner.request("manual")).toBeNull();
    expect(events).toEqual(["syncing", "applied", "synced", "error"]);
    expect(runner.status()).toMatchObject({ phase: "error", error: "检查点写不进去" });
    expect(retries).toHaveLength(1);
  });
});

/* ============================================================================
   本地写之后的去抖
   ============================================================================ */

describe("§5.3 · 本地写之后去抖推一次", () => {
  /** 一个可手动推进的定时器。 */
  function fakeTimers() {
    const queued: { fn: () => void; ms: number }[] = [];
    return {
      queued,
      setTimeoutFn: (fn: () => void, ms: number) => {
        const entry = { fn, ms };
        queued.push(entry);
        return entry;
      },
      clearTimeoutFn: (handle: unknown) => {
        const index = queued.indexOf(handle as { fn: () => void; ms: number });
        if (index >= 0) queued.splice(index, 1);
      },
      /** 跑掉当前排队的那个（模拟去抖到点）。 */
      flush() {
        const entry = queued.shift();
        entry?.fn();
      },
    };
  }

  it("连续多次本地写**只排一个**定时器（去抖，不是每次都排）", () => {
    const timers = fakeTimers();
    const runner = createSyncRunner({ syncOnce: async () => result(), ...timers, localWriteDebounceMs: 1200 });
    runner.scheduleAfterLocalWrite();
    runner.scheduleAfterLocalWrite();
    runner.scheduleAfterLocalWrite();
    expect(timers.queued).toHaveLength(1);
    expect(timers.queued[0]!.ms).toBe(1200);
  });

  it("★ 持续写入不会把推送无限顺延：从第一次写起，最迟 `localWriteMaxWaitMs` 必推", () => {
    const timers = fakeTimers();
    let t = 0;
    const runner = createSyncRunner({
      syncOnce: async () => result(),
      ...timers,
      now: () => t,
      localWriteDebounceMs: 1200,
      localWriteMaxWaitMs: 5000,
    });
    runner.scheduleAfterLocalWrite();
    t = 1000;
    runner.scheduleAfterLocalWrite();
    expect(timers.queued[0]!.ms).toBe(1200);
    // 每次都在去抖到点前又写一次（自动保存每 450ms 一次就是这样）：只剩 500ms 就到最长等待。
    t = 4500;
    runner.scheduleAfterLocalWrite();
    expect(timers.queued).toHaveLength(1);
    expect(timers.queued[0]!.ms).toBe(500);
  });

  it("推过一次之后，最长等待从下一串写入重新算", async () => {
    const timers = fakeTimers();
    let t = 0;
    const runner = createSyncRunner({
      syncOnce: async () => result(),
      ...timers,
      now: () => t,
      localWriteDebounceMs: 1200,
      localWriteMaxWaitMs: 5000,
    });
    runner.scheduleAfterLocalWrite();
    timers.flush();
    await settle();
    t = 60_000;
    runner.scheduleAfterLocalWrite();
    expect(timers.queued[0]!.ms).toBe(1200);
  });

  it("到点之后真的跑一次同步", async () => {
    const timers = fakeTimers();
    let calls = 0;
    const runner = createSyncRunner({
      syncOnce: async () => {
        calls += 1;
        return result();
      },
      ...timers,
    });
    runner.scheduleAfterLocalWrite();
    timers.flush();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(1);
  });

  it("`dispose()` 之后不再跑（关工作区之后一个迟到的定时器不该还在同步）", async () => {
    const timers = fakeTimers();
    let calls = 0;
    const runner = createSyncRunner({
      syncOnce: async () => {
        calls += 1;
        return result();
      },
      ...timers,
    });
    runner.scheduleAfterLocalWrite();
    runner.dispose();
    // 定时器已经被清掉；就算有人手动放行，`request` 也不再干活。
    expect(timers.queued).toHaveLength(0);
    await runner.request("manual");
    expect(calls).toBe(0);
  });

  it("`dispose()` 之后再 `scheduleAfterLocalWrite()` 也不排定时器", () => {
    const timers = fakeTimers();
    const runner = createSyncRunner({ syncOnce: async () => result(), ...timers });
    runner.dispose();
    runner.scheduleAfterLocalWrite();
    expect(timers.queued).toHaveLength(0);
    void vi;
  });
});

/* ============================================================================
   §5.3 · 状态 → 界面文案
   ============================================================================ */

describe("§5.3 · 状态栏文案：三种「说准」", () => {
  it("★ `signed-out` 用**文档指定的**文案，且标记为「需要用户动手」", () => {
    /*
     * §1.5 代价 2 与第 2030 行都要求 401 时给明确文案。写成「同步失败」会让用户
     * 去查网络 —— 而这条**只有用户自己能解决**（重新登录）。
     */
    const text = describeSyncStatus({ phase: "signed-out", lastSyncedAt: null });
    expect(text.label).toContain("需要重新登录");
    expect(text.detail).toContain("重新登录");
    // 状态栏据此决定要不要给一个可点的入口。
    expect(text.actionable).toBe(true);
    // 绝不能退化成一句笼统的「同步失败」。
    expect(text.label).not.toBe("同步失败");
  });

  it("★ `offline` 与 `error` **不是一回事**（前者等等就好，后者要人管）", () => {
    const offline = describeSyncStatus({ phase: "offline", error: "连不上", lastSyncedAt: null });
    const error = describeSyncStatus({ phase: "error", error: "配额满了", code: "quota", lastSyncedAt: null });
    expect(offline.label).toBe("离线");
    expect(offline.tone).toBe("warn");
    expect(error.label).toBe("同步失败");
    expect(error.tone).toBe("error");
    expect(offline.label).not.toBe(error.label);
  });

  it("★ 冲突数必须**露出来**（冲突是「只报不猜」的，不说就等于永远不解决）", () => {
    const none = describeSyncStatus({ phase: "idle", lastSyncedAt: 1, conflicts: 0 });
    const some = describeSyncStatus({ phase: "idle", lastSyncedAt: 1, conflicts: 3 });
    expect(none.label).toBe("已同步");
    expect(some.label).toContain("3");
    expect(some.actionable).toBe(true);
    expect(some.detail).toContain("自己决定");
  });

  it("从未同步过 ⇒ 说「尚未同步」（而不是「已同步」）", () => {
    expect(describeSyncStatus({ phase: "idle", lastSyncedAt: null, conflicts: 0 }).label).toBe("尚未同步");
  });

  it("同步中 ⇒ busy（界面据此转圈，且不该再给一个「立即同步」按钮）", () => {
    const text = describeSyncStatus({ phase: "syncing", startedAt: 1, progress: null });
    expect(text.label).toBe("同步中…");
    expect(text.tone).toBe("busy");
    expect(text.actionable).toBe(false);
  });

  it("每个状态都有文案（`switch` 没有漏分支）", () => {
    const all: SyncStatus[] = [
      { phase: "idle", lastSyncedAt: null, conflicts: 0 },
      { phase: "idle", lastSyncedAt: 1, conflicts: 1 },
      { phase: "syncing", startedAt: 1, progress: null },
      { phase: "offline", error: "x", lastSyncedAt: null },
      { phase: "signed-out", lastSyncedAt: null },
      { phase: "error", error: "x", code: "server", lastSyncedAt: null },
    ];
    for (const status of all) {
      const text = describeSyncStatus(status);
      expect(text.label.length, status.phase).toBeGreaterThan(0);
    }
  });
});

/* ============================================================================
   ★ 失败之后**自动重试**（2026-10-22）

   以前失败之后没有任何重试：触发源只有「启动 / 远端信号 / 本地写 / 手点」，
   它们在失败之后**都不会再来** —— 远端没人在改、用户也没在编辑时，一次 429
   或断网就让这台设备永远停在那里，而状态栏还写着「网络恢复后会自动重试」。
   ============================================================================ */

describe("★ 失败之后自动重试（指数退避）", () => {
  /** 只排一个定时器的假计时器（记录延迟，用例自己放行）。 */
  function retryTimers() {
    let next: (() => void) | null = null;
    const delays: number[] = [];
    return {
      setTimeoutFn: (fn: () => void, ms: number) => {
        next = fn;
        delays.push(ms);
        return { id: delays.length };
      },
      clearTimeoutFn: () => {
        next = null;
      },
      get delays() {
        return delays;
      },
      get pending() {
        return next !== null;
      },
      /** 让排着的那个到点。 */
      fire() {
        const fn = next;
        next = null;
        fn?.();
      },
    };
  }

  it("★ 网络失败 ⇒ 5 秒后自动再来一次（不是等人点）", async () => {
    const timers = retryTimers();
    let calls = 0;
    const runner = createSyncRunner({
      syncOnce: async () => {
        calls += 1;
        if (calls === 1) throw new SyncProviderError("network", "连不上", null);
        return result();
      },
      ...timers,
    });

    await runner.request("manual");
    expect(calls).toBe(1);
    expect(timers.pending).toBe(true);
    expect(timers.delays).toEqual([5000]);

    timers.fire();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(2);
    // 成功之后不该再排。
    expect(timers.pending).toBe(false);
  });

  it("连续失败 ⇒ 退避翻倍，且封顶在 2 分钟", async () => {
    const timers = retryTimers();
    let calls = 0;
    const runner = createSyncRunner({
      syncOnce: async () => {
        calls += 1;
        throw new SyncProviderError("server", "500", 500);
      },
      ...timers,
      retryBaseDelayMs: 1000,
      retryMaxDelayMs: 8000,
    });

    await runner.request("manual");
    for (let index = 0; index < 5; index += 1) {
      timers.fire();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    // 1000 → 2000 → 4000 → 8000 → 8000（封顶）。
    expect(timers.delays).toEqual([1000, 2000, 4000, 8000, 8000, 8000]);
    expect(calls).toBe(6);
  });

  it("**不可重试**的失败不排**（登录失效重试一万次也不会好）", async () => {
    const timers = retryTimers();
    const runner = createSyncRunner({
      syncOnce: async () => {
        throw new SyncProviderError("signed-out", "令牌无效", 401);
      },
      ...timers,
    });
    await runner.request("manual");
    expect(timers.pending).toBe(false);
  });

  it("`dispose()` 取消挂着的重试（关工作区之后不该偷偷再同步）", async () => {
    const timers = retryTimers();
    let calls = 0;
    const runner = createSyncRunner({
      syncOnce: async () => {
        calls += 1;
        throw new SyncProviderError("network", "断网", null);
      },
      ...timers,
    });
    await runner.request("manual");
    expect(timers.pending).toBe(true);
    runner.dispose();
    expect(timers.pending).toBe(false);
    expect(calls).toBe(1);
  });

  it("成功一次之后退避计数归零（不会带着上次的长延迟）", async () => {
    const timers = retryTimers();
    let calls = 0;
    const runner = createSyncRunner({
      syncOnce: async () => {
        calls += 1;
        // 第 1 次失败、第 2 次成功；之后再失败应当**从头**退避（1000，而不是 4000）。
        if (calls === 2) return result();
        throw new SyncProviderError("network", "断网", null);
      },
      ...timers,
      retryBaseDelayMs: 1000,
    });

    await runner.request("manual"); // 第 1 次：失败 ⇒ 排 1000
    timers.fire();
    await new Promise((resolve) => setTimeout(resolve, 0)); // 第 2 次：成功
    await runner.request("manual"); // 第 3 次：失败 ⇒ 又是 1000
    expect(timers.delays).toEqual([1000, 1000]);
  });
});


/* ============================================================================
   ★ 补跑期间到来的请求不丢
   ============================================================================ */

describe("★ 补跑期间到来的请求不丢", () => {
  it("★ 第二轮进行中又来一次请求 ⇒ 第二轮跑完**再跑一轮**（以前会被静默丢掉）", async () => {
    const sync = controllable();
    const runner = createSyncRunner({ syncOnce: sync.syncOnce });
    const first = runner.request("startup");
    await settle();
    void runner.request("local-write"); // 第一轮期间 ⇒ 合并成补跑
    sync.open();
    await settle();
    expect(sync.calls).toBe(2); // 补跑开始了
    void runner.request("local-write"); // 补跑期间又保存了一次
    sync.open();
    await settle();
    expect(sync.calls).toBe(3);
    sync.open();
    await first;
    expect(sync.calls).toBe(3);
  });

  it("失败的那一轮期间有人请求过 ⇒ 照常再跑一轮，只多一轮", async () => {
    let calls = 0;
    const releases: (() => void)[] = [];
    const runner = createSyncRunner({
      syncOnce: async () => {
        calls += 1;
        await new Promise<void>((resolve) => releases.push(resolve));
        throw new Error("坏了");
      },
    });
    const first = runner.request("startup");
    await settle();
    void runner.request("local-write");
    releases[0]!();
    await settle();
    expect(calls).toBe(2);
    releases[1]!();
    await first;
    expect(calls).toBe(2);
    expect(runner.status().phase).toBe("error");
  });

  it("同步进行中收到「已是最新」⇒ 不抢先把状态改成 idle", async () => {
    const sync = controllable();
    const runner = createSyncRunner({ syncOnce: sync.syncOnce });
    const running = runner.request("startup");
    await settle();
    runner.noteUpToDate();
    expect(runner.status().phase).toBe("syncing");
    sync.open();
    await running;
    expect(runner.status().phase).toBe("idle");
  });
});

describe("与同步互斥的一段（exclusive）", () => {
  it("等正在跑的一轮结束才执行，执行期间来的请求排在它后面", async () => {
    const order: string[] = [];
    let release: () => void = () => undefined;
    const sync = controllable();
    const runner = createSyncRunner({
      syncOnce: async () => {
        order.push("sync");
        return sync.syncOnce();
      },
    });
    const round = runner.request("startup");
    const job = runner.exclusive(async () => {
      order.push("job");
      await new Promise<void>((resolve) => (release = resolve));
      order.push("job-end");
      return 7;
    });
    await settle();
    expect(order).toEqual(["sync"]);
    sync.open();
    await round;
    await settle();
    expect(order).toEqual(["sync", "job"]);

    const next = runner.request("manual");
    await settle();
    expect(order).toEqual(["sync", "job"]);
    release();
    expect(await job).toBe(7);
    await settle();
    expect(order).toEqual(["sync", "job", "job-end", "sync"]);
    sync.open();
    await next;
  });

  it("里面抛错照样抛给调用方，之后的同步不受影响", async () => {
    const runner = createSyncRunner({ syncOnce: async () => result() });
    await expect(runner.exclusive(async () => { throw new Error("写不进去"); })).rejects.toThrow("写不进去");
    expect(await runner.request("manual")).not.toBeNull();
  });

  it("noteConflicts 立刻更新状态，不用等下一轮", async () => {
    const seen: SyncStatus[] = [];
    const runner = createSyncRunner({ syncOnce: async () => result(), onStatus: (status) => seen.push(status) });
    await runner.request("startup");
    runner.noteConflicts(1);
    expect(seen.at(-1)).toMatchObject({ phase: "idle", conflicts: 1 });
  });
});

describe("关掉之后（dispose），还没开始的那一轮不再开始", () => {
  /** 一段停在半路的 `exclusive`，后面可以排队。 */
  function setup() {
    let calls = 0;
    const seen: SyncStatus[] = [];
    const timers: (() => void)[] = [];
    const releases: (() => void)[] = [];
    const runner = createSyncRunner({
      syncOnce: async () => {
        calls += 1;
        await new Promise<void>((resolve) => releases.push(resolve));
        return result({ pushed: calls });
      },
      onStatus: (status) => seen.push(status),
      setTimeoutFn: (fn) => timers.push(fn),
      clearTimeoutFn: () => undefined, // 取消不掉：到点的回调照样会来
    });
    let release!: () => void;
    const block = () => runner.exclusive(async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return "做完了";
    });
    return { runner, seen, timers, releases, block, release: () => release(), calls: () => calls };
  }

  it.each(["manual", "local-write", "signal", "focus", "startup", "retry"] as const)(
    "排在 exclusive 后面的一轮（%s）：不跑、不报状态，等它的人拿到 null，exclusive 自己做完",
    async (trigger) => {
      const world = setup();
      const job = world.block();
      const queued = world.runner.request(trigger, trigger === "signal" ? () => true : undefined);
      world.runner.dispose();
      world.release();
      expect(await job).toBe("做完了");
      expect(await queued).toBeNull();
      expect(world.calls()).toBe(0);
      expect(world.seen).toEqual([]);
    },
  );

  it("去抖到点之后才排上队的，同样不跑；关掉之后才到点的也不跑", async () => {
    const world = setup();
    const job = world.block();
    world.runner.scheduleAfterLocalWrite();
    world.timers[0]!(); // 到点：排在 exclusive 后面
    world.runner.dispose();
    world.timers[0]!(); // 迟到的回调
    world.release();
    await job;
    await settle();
    expect(world.calls()).toBe(0);
    expect(world.seen).toEqual([]);
  });

  it("退避重试到点之后排上队的，同样不跑", async () => {
    let calls = 0;
    const timers: (() => void)[] = [];
    const runner = createSyncRunner({
      syncOnce: async () => {
        calls += 1;
        throw new SyncProviderError("network", "断网");
      },
      setTimeoutFn: (fn) => timers.push(fn),
      clearTimeoutFn: () => undefined,
    });
    await runner.request("startup");
    let release!: () => void;
    const job = runner.exclusive(() => new Promise<void>((resolve) => (release = resolve)));
    timers[0]!();
    runner.dispose();
    release();
    await job;
    await settle();
    expect(calls).toBe(1);
    expect(timers).toHaveLength(1);
  });

  it("已经开始的那一轮照旧收尾；排在它后面的 exclusive 照样执行，补跑的那一轮不再开始", async () => {
    const world = setup();
    const first = world.runner.request("startup");
    await settle();
    const job = world.runner.exclusive(async () => "排队的也做了");
    void world.runner.request("local-write");
    world.runner.dispose();
    world.releases[0]!();
    expect(await first).toMatchObject({ pushed: 1 });
    expect(await job).toBe("排队的也做了");
    await settle();
    expect(world.calls()).toBe(1);
    expect(world.seen.map((status) => status.phase)).toEqual(["syncing", "idle"]);
  });

  it("补跑的那一轮还排着就关掉 ⇒ 调用方拿到的是真正跑完的那一轮", async () => {
    const world = setup();
    const first = world.runner.request("manual");
    await settle();
    const job = world.block();
    void world.runner.request("local-write");
    world.releases[0]!();
    await settle(); // 第一轮完了，exclusive 正在做，补跑排在它后面
    world.runner.dispose();
    world.release();
    await job;
    expect(await first).toMatchObject({ pushed: 1 });
    expect(world.calls()).toBe(1);
  });
});
