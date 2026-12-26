/**
 * 「把工作区接上同步」的用例。
 *
 * ## 这里几乎每一条都在验「**宁可什么都不做**」
 *
 * 接线层的失败方式与别处不同：它不会算错什么，它会**做了不该做的事** ——
 * 往用户没同意的地址发数据、发一个没有凭证的请求、
 * 或者最糟的：**把本该加密的内容以明文发出去**。
 *
 * 所以下面每一条都在试「怎么让它退化成更糟的行为」，并断言它没有。
 */
import { describe, expect, it, vi } from "vitest";
import { attachWorkspaceSync, knownCursorFor } from "./attach";
import { createSyncLedger } from "./state";
import { createMemoryCursorStore } from "./cursor";
import { DISABLED_SYNC, type WorkspaceRecord, type WorkspaceSyncConfig } from "../data/workspaces";
import type { FileSystemBackend } from "../fs/types";

const NOTEBOOK = "11111111-2222-4333-8444-555555555555";

/** 一个设备会话令牌（形状对就行：attach 不校验它，服务端才校验）。 */
function keyText(): string {
  return "ons_" + "t".repeat(43);
}

function recordWith(sync: WorkspaceSyncConfig): WorkspaceRecord {
  return { id: "w1", name: "笔记", kind: "node", location: "/tmp/x", addedAt: 0, lastOpenedAt: 0, sync };
}

function enabled(overrides: Partial<WorkspaceSyncConfig> = {}): WorkspaceSyncConfig {
  return { enabled: true, baseUrl: "https://notes.example.com", notebookId: NOTEBOOK, cryptoMode: "none", accountRef: "a", ...overrides };
}

function emptyBackend(): FileSystemBackend {
  return {
    kind: "node",
    label: "假",
    canWrite: true,
    list: async () => [],
    readText: async () => "",
    readBytes: async () => new Uint8Array(),
    writeText: async () => undefined,
    writeBytes: async () => undefined,
    mkdir: async () => undefined,
    remove: async () => undefined,
    move: async () => undefined,
    exists: async () => true,
    stat: async () => null,
  } as unknown as FileSystemBackend;
}

function ledger() {
  return createSyncLedger({ baseUrl: "https://notes.example.com", notebookId: NOTEBOOK, cryptoMode: "none", protocolVersion: 1 });
}

describe("根 .gitignore 解析失败", () => {
  it("不接上同步（宁可停下，也不猜一套更宽的范围）", async () => {
    const bad = {
      toString() {
        throw new Error("坏行");
      },
    } as unknown as string;
    const result = await attach({ gitignoreText: bad });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("gitignore-invalid");
      expect(result.message).toContain("解析失败");
      expect(result.message).toContain("坏行");
    }
  });
});

/** 一个不会真的发请求的 provider 桩。 */
function stubProvider() {
  return {
    name: "stub",
    tree: async () => ({ entries: [], truncated: false }),
    changes: async () => ({ changes: [], cursor: null, truncated: false, resync: false }),
    read: async () => null,
    put: async () => ({ conflict: false as const }),
    delete: async () => ({ gone: true as const }),
    checkpoint: async () => undefined,
    purgeBefore: async () => 0,
  } as never;
}

async function attach(overrides: Partial<Parameters<typeof attachWorkspaceSync>[0]> = {}) {
  return attachWorkspaceSync({
    record: recordWith(enabled()),
    backend: emptyBackend(),
    ledger: ledger(),
    authToken: keyText(),
    provider: stubProvider(),
    ...overrides,
  });
}

/* ============================================================================
   ★ 三处「宁可什么都不做」
   ============================================================================ */

describe("★ §5.1 · 关掉就**连 provider 都不建**", () => {
  it("`enabled: false` ⇒ `disabled`，且**一次网络请求都不发**", async () => {
    /*
     * 建了 provider 就有可能被别处顺手用上 —— 所以这里根本不建。
     * 断言的是「没发请求」，不是「返回了 ok:false」。
     */
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const result = await attach({ record: recordWith({ ...DISABLED_SYNC }), provider: undefined });
      expect(result).toEqual({ ok: false, reason: "disabled", message: expect.any(String) });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("没有 `sync` 字段（老记录）⇒ 也当 `disabled`", async () => {
    const result = await attach({ record: { id: "w", name: "n", kind: "node", location: "/x", addedAt: 0, lastOpenedAt: 0 }, provider: undefined });
    expect(result).toMatchObject({ ok: false, reason: "disabled" });
  });

  it("半配好（缺 notebookId）⇒ `incomplete`，不发请求", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const result = await attach({ record: recordWith(enabled({ notebookId: "" })), provider: undefined });
      expect(result).toMatchObject({ ok: false, reason: "incomplete" });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("★ 没登录 ⇒ 明确说「没登录」，**不静默降级**", () => {
  it("没有会话令牌 ⇒ `signed-out`（而不是发一个没有凭证的请求）", async () => {
    /*
     * 「先连上试试」会发出一个无凭证请求，服务端只能回 401 ——
     * 用户看到「同步失败」，一个指向错误方向的报错（真因是「还没登录」）。
     */
    for (const authToken of [null, ""]) {
      const result = await attach({ authToken, provider: undefined });
      expect(result).toMatchObject({ ok: false, reason: "signed-out" });
      expect((result as { message: string }).message).toContain("登录");
    }
  });
});

describe("★★ E2EE 拿不到 notebookKey ⇒ **抛**，绝不退回明文", () => {
  it("★ 抛，而不是「明文也能跑」", async () => {
    /*
     * 这是整个文件里唯一「宁可炸也不降级」的地方。
     *
     * 退回明文意味着**把本该加密的内容以明文发出去**，而用户以为自己开着 E2EE ——
     * 那不是「功能少了一点」，那是**安全承诺被静默违背**。
     */
    await expect(attach({ record: recordWith(enabled({ cryptoMode: "user-key" })), provider: stubProvider() })).rejects.toThrow(/不会.*退回明文/);
  });

  it("给了 notebookKey 就能接上", async () => {
    const result = await attach({
      record: recordWith(enabled({ cryptoMode: "user-key" })),
      notebookKeyForNotebook: () => new Uint8Array(32).fill(7),
      provider: stubProvider(),
    });
    expect(result.ok).toBe(true);
  });
});

/* ============================================================================
   接上了之后
   ============================================================================ */

describe("接上之后", () => {
  it("正常配置 ⇒ 拿到一个 controller（可以 start/stop）", async () => {
    const result = await attach();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(typeof result.controller.start).toBe("function");
    expect(typeof result.controller.stop).toBe("function");
  });

  it("`realtime: false` ⇒ 不订阅实时，但仍然能同步", async () => {
    const opened: string[] = [];
    const result = await attach({
      realtime: false,
      openEventStream: (url) => {
        opened.push(url);
        return { close: () => undefined, addEventListener: () => undefined };
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    result.controller.start();
    // 没建流。
    expect(opened).toEqual([]);
    result.controller.stop();
  });

  it("★ 建流时令牌走**查询串**（`EventSource` 不能设置请求头 —— §4.7 第 529 行）", async () => {
    const opened: string[] = [];
    const result = await attach({
      openEventStream: (url) => {
        opened.push(url);
        return { close: () => undefined, addEventListener: () => undefined };
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    result.controller.start();
    expect(opened).toHaveLength(1);
    expect(opened[0]).toContain("/v1/events?nb=");
    expect(opened[0]).toContain("authToken=");
    result.controller.stop();
  });
});

describe("knownCursorFor：什么情况下**不认**游标", () => {
  /** 造一个账本：每条都当作「以前同步成功过」。 */
  const ledgerWith = (paths: string[]) => {
    const ledger = createSyncLedger({
      baseUrl: "https://e.com",
      notebookId: NOTEBOOK,
      cryptoMode: "none",
      protocolVersion: 1,
    });
    ledger.cursorVersion = "v1";
    paths.forEach((path, index) => {
      ledger.files[path] = { bid: index + 1, localHash: "l", remoteHash: "r", rev: "1-a", imported: true, syncedAt: 0 };
    });
    return ledger;
  };

  it("没有游标存储 ⇒ 返回 undefined（controller 会退回「启动无条件同步一轮」）", () => {
    expect(knownCursorFor(ledgerWith(["a.md"]), undefined, "key")).toBeUndefined();
  });

  it("★ 账本为空 ⇒ 即使存着游标也返回 null（全新 / 被清空的工作区必须同步一轮）", () => {
    /*
     * 这正是「换成一个空文件夹后什么都不拉、必须手点同步」的那条：
     * 游标和服务端一致只说明**远端没动过**，不说明**本机有文件**。
     */
    const store = createMemoryCursorStore({ [`${NOTEBOOK}|E:/notes`]: { cursor: "42", ledgerVersion: "v1" } });
    const known = knownCursorFor(ledgerWith([]), store, `${NOTEBOOK}|E:/notes`)!;
    expect(known()).toBeNull();
  });

  it("账本非空 ⇒ 返回**该工作区**的游标（不串到别的工作区）", () => {
    const store = createMemoryCursorStore({
      [`${NOTEBOOK}|E:/a`]: { cursor: "11", ledgerVersion: "v1" },
      [`${NOTEBOOK}|E:/b`]: { cursor: "22", ledgerVersion: "v1" },
    });
    expect(knownCursorFor(ledgerWith(["a.md"]), store, `${NOTEBOOK}|E:/a`)!()).toBe("11");
    expect(knownCursorFor(ledgerWith(["a.md"]), store, `${NOTEBOOK}|E:/b`)!()).toBe("22");
  });

  it("★ 版本号对不上（目录被还原成旧备份 / 旧账本没有版本号）⇒ 返回 null，连上时不会判成「已是最新」", () => {
    const store = createMemoryCursorStore({ key: { cursor: "42", ledgerVersion: "v2" } });
    const ledger = ledgerWith(["a.md"]);
    expect(knownCursorFor(ledger, store, "key")!()).toBeNull();
    delete ledger.cursorVersion;
    expect(knownCursorFor(ledger, store, "key")!()).toBeNull();
  });
});
