/**
 * 计划是纯函数：给定账本、本机扫描、远端视图，算出这一轮做什么。不发请求、不改传进来的东西。
 */
import { describe, expect, it } from "vitest";
import type { LocalScan } from "./localScan";
import { planRound, type PlanInput, type RoundPlan } from "./roundPlan";
import { createSyncLedger, type RemoteView, type SyncLedger, type SyncLedgerFile } from "./state";

const file = (localHash: string | null, remoteHash: string | null = localHash, extra: Partial<SyncLedgerFile> = {}): SyncLedgerFile => ({
  bid: 1,
  localHash,
  remoteHash,
  rev: null,
  imported: true,
  syncedAt: 0,
  ...extra,
});

function ledgerOf(files: Record<string, SyncLedgerFile>, extra: Partial<SyncLedger> = {}): SyncLedger {
  return { ...createSyncLedger({ baseUrl: "https://x", notebookId: "nb", cryptoMode: "none", protocolVersion: 2 }), files, nextBid: 100, ...extra };
}

const viewOf = (hashes: Record<string, string>): RemoteView => Object.fromEntries(Object.entries(hashes).map(([path, hash]) => [path, { hash, rev: null }]));
const scanOf = (hashes: Record<string, string>, extra: Partial<LocalScan> = {}): LocalScan => ({
  files: Object.entries(hashes).map(([path, hash]) => ({ path, hash, bytes: 1 })),
  unreadable: [],
  failed: [],
  ...extra,
});

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** 算一次计划，顺带核对它确实是纯的：输入整个冻住，算两次结果一样。 */
function plan(input: { ledger: SyncLedger; local: LocalScan; remote: Record<string, string>; truncated?: boolean } & Partial<Pick<PlanInput, "ignored" | "canFollowRenames">>): RoundPlan {
  const full: PlanInput = {
    ledger: deepFreeze(input.ledger),
    scan: deepFreeze(input.local),
    remote: deepFreeze({ view: viewOf(input.remote), truncated: input.truncated ?? false, unknown: {} }),
    ignored: input.ignored ?? (() => false),
    now: 7,
    canFollowRenames: input.canFollowRenames ?? false,
  };
  const result = planRound(full);
  const again = planRound(full);
  if (result.step !== "run" || again.step !== "run") throw new Error("这里不该先改名");
  expect({ ...again, spellOnDisk: null }).toEqual({ ...result, spellOnDisk: null });
  return result;
}

const actions = (result: RoundPlan) => ({
  push: result.push.map((item) => item.file.path),
  deleteRemote: result.deleteRemote,
  download: result.download.map((item) => item.path),
  deleteLocal: result.deleteLocal,
  conflicts: [...result.collisions, ...result.conflicts, ...result.compare, ...result.stillPending].map((item) => `${item.path} ${item.kind}`),
});
const NOTHING = { push: [], deleteRemote: [], download: [], deleteLocal: [], conflicts: [] };

describe("三方比对", () => {
  it("两边都没变 ⇒ 什么都不做", () => {
    expect(actions(plan({ ledger: ledgerOf({ "a.md": file("1") }), local: scanOf({ "a.md": "1" }), remote: { "a.md": "1" } }))).toEqual(NOTHING);
  });

  it("每条路径各按自己的情况：推、拉、删远端、删本机、冲突", () => {
    const result = plan({
      ledger: ledgerOf(Object.fromEntries(["本机改", "远端改", "本机删", "远端删", "都改", "本机删远端改", "远端删本机改"].map((path) => [path, file("1")]))),
      local: scanOf({ 本机改: "2", 远端改: "1", 远端删: "1", 都改: "2", 远端删本机改: "2", 本机新: "n" }),
      remote: { 本机改: "1", 远端改: "3", 本机删: "1", 都改: "3", 本机删远端改: "3", 远端新: "m" },
    });
    expect(actions(result)).toEqual({
      push: ["本机新", "本机改"],
      deleteRemote: ["本机删"],
      download: ["远端改", "远端新"],
      deleteLocal: ["远端删"],
      conflicts: ["本机删远端改 deleted-locally-modified-remotely", "远端删本机改 deleted-remotely-modified-locally", "都改 both-modified"],
    });
    // 「都改」要先比正文才知道算不算冲突；另外两条已经记进账本。基线一个字都不改。
    expect(result.compare.map((item) => item.path)).toEqual(["都改"]);
    expect(result.ledger.files["本机删远端改"]).toMatchObject({ localHash: "1", remoteHash: "1", pendingConflict: { localId: null, remoteId: "3" } });
  });

  it("两边改成了同一份 ⇒ 只对齐账本", () => {
    const result = plan({ ledger: ledgerOf({ "a.md": file("1") }), local: scanOf({ "a.md": "2", "b.md": "x" }), remote: { "a.md": "2", "b.md": "x" } });
    expect(actions(result)).toEqual(NOTHING);
    expect(result.ledger.files["a.md"]).toMatchObject({ localHash: "2", remoteHash: "2" });
    expect(result.ledger.files["b.md"]).toMatchObject({ localHash: "x", remoteHash: "x" });
  });

  it("换上新的远端视图；树没列全 ⇒ 挂起本机删除，也不把这份残缺的视图存下来", () => {
    const input = { ledger: ledgerOf({ "a.md": file("1"), "b.md": file("1") }, { remoteView: viewOf({ 旧: "0" }) }), local: scanOf({ "a.md": "1", "b.md": "1" }), remote: { "a.md": "1" } };
    const whole = plan(input);
    expect(whole.deleteLocal).toEqual(["b.md"]);
    expect(whole.ledger.remoteView).toEqual(viewOf({ "a.md": "1" }));
    const partial = plan({ ...input, truncated: true });
    expect(partial.deleteLocal).toEqual([]);
    expect(partial.suspendedDeletes).toEqual(["b.md"]);
    expect(partial.ledger.remoteView).toBeUndefined();
  });

  it("本机没扫全 ⇒ 不推断「本机删了」", () => {
    const result = plan({ ledger: ledgerOf({ "锁着/a.md": file("1") }), local: scanOf({}, { unreadable: [{ path: "锁着", message: "EACCES" }] }), remote: { "锁着/a.md": "1" } });
    expect(result.deleteRemote).toEqual([]);
    expect(result.suspendedPushDeletes).toEqual(["锁着/a.md"]);
  });

  it("本机有一个文件读不出来 ⇒ 不推不拉不删，远端对它的改动记着没做完", () => {
    const failed = [{ path: "a.md", stage: "read" as const, message: "EACCES", retryable: true }];
    const changed = plan({ ledger: ledgerOf({ "a.md": file("1") }), local: scanOf({}, { failed }), remote: { "a.md": "2" } });
    expect(actions(changed)).toEqual(NOTHING);
    expect(changed.pullIncomplete).toBe(true);
    expect(plan({ ledger: ledgerOf({ "a.md": file("1") }), local: scanOf({}, { failed }), remote: { "a.md": "1" } }).pullIncomplete).toBe(false);
  });

  it("被忽略的路径不参与，但视图里照记：解除忽略后马上接得上", () => {
    const input = { ledger: ledgerOf({}), local: scanOf({}), remote: { "密.md": "1" } };
    const hidden = plan({ ...input, ignored: (path) => path === "密.md" });
    expect(actions(hidden)).toEqual(NOTHING);
    expect(hidden.ledger.remoteView).toHaveProperty(["密.md"]);
    expect(plan(input).download.map((item) => item.path)).toEqual(["密.md"]);
  });
});

describe("挂着的冲突", () => {
  const pending = (localId: string, remoteId: string, extra: object = {}) => ({ kind: "both-modified" as const, localId, remoteId, at: 1, ...extra });

  it("这一对版本比过正文 ⇒ 照旧列着，不再取远端正文、不推", () => {
    const result = plan({ ledger: ledgerOf({ "a.md": file("1", "1", { pendingConflict: pending("2", "3", { formatChecked: true }) }) }), local: scanOf({ "a.md": "2" }), remote: { "a.md": "3" } });
    expect(result.compare).toEqual([]);
    expect(actions(result)).toEqual({ ...NOTHING, conflicts: ["a.md both-modified"] });
    expect(result.ledger.files["a.md"]?.pendingConflict?.formatChecked).toBe(true);
  });

  it("基线比视图旧、本机又改了（正在打字时远端改了同一篇）⇒ 仍是冲突，绝不当成普通修改推上去", () => {
    for (const base of ["1", null]) {
      const result = plan({ ledger: ledgerOf({ "a.md": file(base, base, { pendingConflict: pending("2", "3", { formatChecked: true }) }) }), local: scanOf({ "a.md": "2 又改" }), remote: { "a.md": "3" } });
      expect(actions(result)).toEqual({ ...NOTHING, conflicts: ["a.md both-modified"] });
      expect(result.compare).toHaveLength(1); // 换了一对版本，要重新比一次
    }
  });

  it("有一边改回了冲突前的那一版 ⇒ 按普通的单边修改处理", () => {
    const ledger = () => ledgerOf({ "a.md": file("1", "1", { pendingConflict: pending("2", "3") }) });
    expect(actions(plan({ ledger: ledger(), local: scanOf({ "a.md": "1" }), remote: { "a.md": "3" } }))).toEqual({ ...NOTHING, download: ["a.md"] });
    expect(actions(plan({ ledger: ledger(), local: scanOf({ "a.md": "2" }), remote: { "a.md": "1" } }))).toEqual({ ...NOTHING, push: ["a.md"] });
  });

  it("占位条目（没有远端基线）在远端还有时不会被当成「远端删了」", () => {
    const result = plan({ ledger: ledgerOf({ "a.md": file(null, null, { pendingConflict: pending("2", "3", { formatChecked: true }) }) }), local: scanOf({ "a.md": "2" }), remote: { "a.md": "3", "b.md": "n" } });
    expect(result.deleteLocal).toEqual([]);
    expect(result.download.map((item) => item.path)).toEqual(["b.md"]);
  });
});

describe("改名、删除保护", () => {
  it("别的设备只改了大小写 ⇒ 先要求本机跟着改名；做不到就按碰撞列出来", () => {
    const input: PlanInput = {
      ledger: ledgerOf({ "Readme.md": file("1") }),
      scan: scanOf({ "Readme.md": "1" }),
      remote: { view: viewOf({ "README.md": "1" }), truncated: false, unknown: {} },
      ignored: () => false,
      now: 7,
      canFollowRenames: true,
    };
    expect(planRound(input)).toMatchObject({ step: "follow-renames", renames: [{ from: "Readme.md", to: "README.md" }] });
    const stuck = planRound({ ...input, canFollowRenames: false });
    expect(stuck.step === "run" && stuck.collisions.map((item) => item.path)).toEqual(["README.md", "Readme.md"]);
  });

  it("本机只改了大小写 ⇒ 推新名时带上旧名，不另算一次删除", () => {
    const result = plan({ ledger: ledgerOf({ "Readme.md": file("1") }), local: scanOf({ "README.md": "1" }), remote: { "Readme.md": "1" } });
    expect(result.push).toEqual([{ file: { path: "README.md", hash: "1", bytes: 1 }, renamedFrom: "Readme.md" }]);
    expect(result.deleteRemote).toEqual([]);
  });

  it("本机一次删掉一大批 ⇒ 整批拦下；点过「恢复」⇒ 从视图里拉回来", () => {
    const paths = Array.from({ length: 30 }, (_, index) => `n${String(index).padStart(2, "0")}.md`);
    const files = Object.fromEntries(paths.map((path, index) => [path, file(`h${index}`)]));
    const remote = Object.fromEntries(paths.map((path, index) => [path, `h${index}`]));
    const held = plan({ ledger: ledgerOf(files), local: scanOf({}), remote });
    expect(held.deleteRemote).toEqual([]);
    expect(held.heldPushDeletes).toEqual(paths);
    const pendingDeletions = paths.map((path) => ({ side: "push" as const, path, decision: "restore" as const }));
    const restored = plan({ ledger: ledgerOf(files, { pendingDeletions }), local: scanOf({}), remote });
    expect(restored.download.map((item) => item.path)).toEqual(paths);
    expect(restored.restoring).toEqual(paths);
  });
});
