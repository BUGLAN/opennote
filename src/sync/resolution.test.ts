/**
 * 冲突裁决（L3 收尾）的用例。
 *
 * 引擎（L2）只报不猜；这里的两个动作是用户**点过头**的覆盖/让步。
 * 钉住四件事：
 * 1. 「采用远端」后账本基线与磁盘一致，下一轮同步是**空转**；
 * 2. 「保留本地」用 CAS 覆盖远端 —— 即使账本里的基准已过期（以服务端返回的
 *    当前值重试一次，因为用户的意图就是覆盖）；
 * 3. 裁决只改**这一端**的事实：另一端仍处于冲突，要它自己裁决后才收敛；
 * 4. 一边已经删了（删除类冲突）⇒ 按用户选的那一边把删除执行到底，并清掉待裁决标记。
 *    引擎会挡住挂着冲突的路径，所以任何一个出口「如实失败」都等于永久卡死；
 * 5. 四条路都先把放弃的那一份存进历史；存不上就不裁决，两边原样不动。
 */
import { describe, expect, it } from "vitest";
import { idForPath } from "../../shared/paths";
import { createSyncLedger } from "./state";
import { createMemoryProvider } from "./providers/memory";
import { createSyncSession } from "./session";
import { previewConflict, resolveConflictWithLocal, resolveConflictWithRemote } from "./resolution";
import type { SyncSession } from "./session";
import type { LocalEntry, SyncFileBackend } from "./workspaceFiles";

const NOTEBOOK = "11111111-2222-4333-8444-555555555555";

interface TestBackend extends SyncFileBackend {
  snapshot(): Record<string, string>;
  /** 裁决时存进历史的每一份（按先后）。 */
  history: { path: string; text: string }[];
}

function memoryBackend(files: Record<string, string> = {}): TestBackend {
  const store = new Map(Object.entries(files));
  const encoder = new TextEncoder();
  const history: TestBackend["history"] = [];
  return {
    history,
    snapshot: () => Object.fromEntries(store),
    async saveDiscarded(path, bytes) {
      history.push({ path, text: new TextDecoder().decode(bytes) });
    },
    async list(): Promise<LocalEntry[]> {
      const out: LocalEntry[] = [];
      for (const path of store.keys()) {
        const parts = path.split("/");
        for (let index = 1; index < parts.length; index += 1) out.push({ path: parts.slice(0, index).join("/"), isDir: true });
        out.push({ path, isDir: false });
      }
      return out;
    },
    async read(path) {
      const value = store.get(path);
      if (value === undefined) throw new Error(`没有这个文件：${path}`);
      return encoder.encode(value);
    },
    async write(path, bytes) {
      store.set(path, new TextDecoder().decode(bytes));
    },
    async remove(path) {
      store.delete(path);
    },
    async trash(path) {
      store.delete(path);
      return `.opennote/trash/${path}`;
    },
    async trashDiscarded(path, _bytes, previous) {
      return previous ?? { trashPath: `.opennote/trash/${path}`, created: true };
    },
  };
}

function sessionFor(backend: SyncFileBackend, provider: ReturnType<typeof createMemoryProvider>): SyncSession {
  return createSyncSession({
    config: { enabled: true, baseUrl: "memory://", notebookId: NOTEBOOK, cryptoMode: "none", accountRef: "a" },
    ledger: createSyncLedger({ baseUrl: "memory://", notebookId: NOTEBOOK, cryptoMode: "none", protocolVersion: 1 }),
    provider,
    backend,
    notebookId: NOTEBOOK,
  });
}

/**
 * 造一个**真实的**两端冲突：base → 两边各改 → A 推成功、B 撞 409/三方冲突。
 * 返回 B（冲突方）与 A（对侧）。
 */
async function conflictedPair(): Promise<{ a: SyncSession; b: SyncSession; backendA: TestBackend; backendB: TestBackend }> {
  const provider = createMemoryProvider();
  const backendA = memoryBackend({ "notes/x.md": "base" });
  const a = sessionFor(backendA, provider);
  await a.syncNow();

  const backendB = memoryBackend({});
  const b = sessionFor(backendB, provider);
  await b.syncNow();

  await backendA.write("notes/x.md", new TextEncoder().encode("A 的版本"));
  await b.deps.writeLocal("notes/x.md", new TextEncoder().encode("B 的最终版"), await b.deps.hashOf(new TextEncoder().encode("base")));
  await a.syncNow();
  const conflicted = await b.syncNow();
  expect(conflicted!.conflicts.length + conflicted!.pushConflicts.length).toBeGreaterThan(0);
  return { a, b, backendA, backendB };
}

describe("采用远端", () => {
  it("把远端那份写回本地，基线对齐，下一轮同步空转", async () => {
    const { b } = await conflictedPair();

    const outcome = await resolveConflictWithRemote(b, "notes/x.md");
    expect(outcome.ok).toBe(true);
    // 裁决之后「待裁决」标记必须消失，否则这条路径会被永久挡住（N1）。
    expect(b.ledger.files["notes/x.md"]?.pendingConflict).toBeUndefined();
    expect(new TextDecoder().decode(await b.deps.readLocal("notes/x.md"))).toBe("A 的版本");

    // ★ 关键：裁决之后下一轮是**空转**（基线对了，不再来回震荡）。
    const again = await b.syncNow();
    expect(again!.pushed).toBe(0);
    expect(again!.pulled).toBe(0);
    expect(again!.conflicts).toHaveLength(0);
  });

  it("远端已删 · 本地改过 ⇒「用远端」= 删掉本地、清标记，下一轮空转", async () => {
    const provider = createMemoryProvider();
    const backendA = memoryBackend({ "notes/x.md": "base" });
    const a = sessionFor(backendA, provider);
    await a.syncNow();
    const backendB = memoryBackend({});
    const b = sessionFor(backendB, provider);
    await b.syncNow();

    await backendA.remove("notes/x.md");
    await a.syncNow();
    await backendB.write("notes/x.md", new TextEncoder().encode("B 改过"));
    const conflicted = await b.syncNow();
    expect(conflicted!.conflicts.map((item) => item.kind)).toEqual(["deleted-remotely-modified-locally"]);
    expect(b.ledger.files["notes/x.md"]?.pendingConflict).toBeDefined();

    const outcome = await resolveConflictWithRemote(b, "notes/x.md");
    expect(outcome.ok).toBe(true);
    expect(backendB.snapshot()["notes/x.md"]).toBeUndefined();
    expect(b.ledger.files["notes/x.md"]).toBeUndefined();

    const again = await b.syncNow();
    expect(again!.conflicts).toHaveLength(0);
    expect(again!.pushed).toBe(0);
    expect(await provider.read(b.deps.didOf("notes/x.md"))).toBeNull();
  });
});

describe("采用远端 · 取远端的途中本机又保存了", () => {
  /** 造一个冲突，并让「用远端」在取远端内容的那一刻撞上一次本机保存。 */
  async function racedResolution(remoteDeleted: boolean) {
    const provider = createMemoryProvider();
    const backendA = memoryBackend({ "notes/x.md": "base" });
    const a = sessionFor(backendA, provider);
    await a.syncNow();
    const backendB = memoryBackend({});
    const b = sessionFor(backendB, provider);
    await b.syncNow();
    const enc = new TextEncoder();
    if (remoteDeleted) await backendA.remove("notes/x.md");
    else await backendA.write("notes/x.md", enc.encode("A 的版本"));
    await a.syncNow();
    await backendB.write("notes/x.md", enc.encode("B 的版本"));
    await b.syncNow();

    const read = provider.read.bind(provider);
    provider.read = async (did) => {
      const result = await read(did);
      await backendB.write("notes/x.md", enc.encode("B 刚保存的"));
      return result;
    };
    const outcome = await resolveConflictWithRemote(b, "notes/x.md");
    return { outcome, disk: backendB.snapshot()["notes/x.md"], entry: b.ledger.files["notes/x.md"] };
  }

  it.each([["远端改过", false], ["远端已删", true]])("%s ⇒ 不动本机那一份，如实报出，冲突仍然挂着", async (_name, remoteDeleted) => {
    const { outcome, disk, entry } = await racedResolution(remoteDeleted);
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("刚刚又保存过");
    expect(disk).toBe("B 刚保存的");
    expect(entry?.pendingConflict).toBeDefined();
  });
});

describe("保留本地 · 远端已删", () => {
  it("显式选择保留本地 ⇒ 以 `baseHash: null` 重建一次，并记录新基线", async () => {
    const provider = createMemoryProvider();
    const backendA = memoryBackend({ "notes/x.md": "base" });
    const a = sessionFor(backendA, provider);
    await a.syncNow();
    const backendB = memoryBackend({});
    const b = sessionFor(backendB, provider);
    await b.syncNow();

    await backendA.remove("notes/x.md");
    await a.syncNow();
    await backendB.write("notes/x.md", new TextEncoder().encode("B 的最终版"));
    const conflicted = await b.syncNow();
    expect(conflicted!.conflicts.map((item) => item.kind)).toEqual(["deleted-remotely-modified-locally"]);
    expect(b.ledger.files["notes/x.md"]?.pendingConflict).toBeDefined();

    const staleBase = b.ledger.files["notes/x.md"]?.remoteHash ?? null;
    expect(staleBase).not.toBeNull();
    const putBases: (string | null)[] = [];
    const originalPut = provider.put.bind(provider);
    provider.put = async (input) => {
      putBases.push(input.baseHash);
      return originalPut(input);
    };

    const outcome = await resolveConflictWithLocal(b, "notes/x.md");
    expect(outcome.ok).toBe(true);
    // 裁决前先读过远端（要存前像），已经知道它删了：不再拿旧基线去撞一次，直接是用户点头后的显式重建。
    expect(putBases).toEqual([null]);

    const remote = await provider.read(b.deps.didOf("notes/x.md"));
    expect(remote).not.toBeNull();
    expect(new TextDecoder().decode(remote!.bytes)).toBe("B 的最终版");
    expect(b.ledger.files["notes/x.md"]).toMatchObject({ remoteHash: remote!.hash, rev: remote!.rev });
    expect(b.ledger.files["notes/x.md"]?.pendingConflict).toBeUndefined();

    const again = await b.syncNow();
    expect(again!.pushed).toBe(0);
    expect(again!.conflicts).toHaveLength(0);

    // 另一端能看到重建后的文档，并把它拉回本地。
    await a.syncNow();
    expect(new TextDecoder().decode(await a.deps.readLocal("notes/x.md"))).toBe("B 的最终版");
  });
});

describe("保留本地（显式覆盖远端）", () => {
  it("覆盖时账本基准过期 ⇒ 以服务端当前值重试；另一台设备裁决「采用远端」后两端收敛", async () => {
    const { a, b } = await conflictedPair();

    // B 裁决「保留我的版本」。账本里的 CAS 基准是 base（旧了），
    // 实现要以服务端返回的当前值（A 的版本）重试一次 —— 用户的意图就是覆盖。
    const outcomeB = await resolveConflictWithLocal(b, "notes/x.md");
    expect(outcomeB.ok).toBe(true);
    expect(await providerReadText(b, "notes/x.md")).toBe("B 的最终版");

    // A 那边自己没再改过 ⇒ 这不是冲突，就是一次普通拉取（拉到 B 的版本）。
    const roundTrip = await a.syncNow();
    expect(roundTrip!.pulled).toBe(1);
    expect(new TextDecoder().decode(await a.deps.readLocal("notes/x.md"))).toBe("B 的最终版");
    expect(new TextDecoder().decode(await a.deps.readLocal("notes/x.md"))).toBe("B 的最终版");

    // 两端收敛：下一轮各自空转。
    const settledA = await a.syncNow();
    const settledB = await b.syncNow();
    expect(settledA!.conflicts).toHaveLength(0);
    expect(settledB!.conflicts).toHaveLength(0);
    expect(settledA!.pushed).toBe(0);
    expect(settledB!.pushed).toBe(0);
  });
});

describe("保留本地 · 本地已删", () => {
  it("本地已删 · 远端改过 ⇒「用我的」= 远端也删掉（墓碑）、清标记，另一端随后收敛", async () => {
    const provider = createMemoryProvider();
    const backendA = memoryBackend({ "notes/x.md": "base" });
    const a = sessionFor(backendA, provider);
    await a.syncNow();
    const backendB = memoryBackend({});
    const b = sessionFor(backendB, provider);
    await b.syncNow();

    await backendA.write("notes/x.md", new TextEncoder().encode("A 改过"));
    await a.syncNow();
    await backendB.remove("notes/x.md");
    const conflicted = await b.syncNow();
    expect([...conflicted!.conflicts, ...conflicted!.pushConflicts].map((item) => item.kind)).toEqual([
      "deleted-locally-modified-remotely",
    ]);

    const outcome = await resolveConflictWithLocal(b, "notes/x.md");
    expect(outcome.ok).toBe(true);
    expect(await provider.read(b.deps.didOf("notes/x.md"))).toBeNull();
    expect(b.ledger.files["notes/x.md"]).toBeUndefined();

    const settledB = await b.syncNow();
    expect(settledB!.conflicts).toHaveLength(0);
    expect(settledB!.pushConflicts).toHaveLength(0);
    // A 自己没再改 ⇒ 按「远端删除」把本地也删掉。
    const settledA = await a.syncNow();
    expect(settledA!.deleted).toBe(1);
    expect(backendA.snapshot()["notes/x.md"]).toBeUndefined();
  });
});

describe("★ 放弃的那一份先进历史，再裁决", () => {
  const bytesOf = (text: string) => new TextEncoder().encode(text);

  /** 造「一边删了、另一边改过」的冲突；`deleted` = 删掉的是哪一边（站在 B 的角度）。 */
  async function deletedPair(deleted: "local" | "remote") {
    const provider = createMemoryProvider();
    const backendA = memoryBackend({ "notes/x.md": "base" });
    const a = sessionFor(backendA, provider);
    await a.syncNow();
    const backendB = memoryBackend({});
    const b = sessionFor(backendB, provider);
    await b.syncNow();
    if (deleted === "remote") {
      await backendA.remove("notes/x.md");
      await backendB.write("notes/x.md", bytesOf("B 改过"));
    } else {
      await backendA.write("notes/x.md", bytesOf("A 改过"));
      await backendB.remove("notes/x.md");
    }
    await a.syncNow();
    await b.syncNow();
    expect(b.ledger.files["notes/x.md"]?.pendingConflict).toBeDefined();
    return { provider, b, backendB };
  }

  it("「用远端」留下本机那份，「用我的」留下远端那份", async () => {
    const remote = await conflictedPair();
    expect((await resolveConflictWithRemote(remote.b, "notes/x.md")).ok).toBe(true);
    expect(remote.backendB.history).toEqual([{ path: "notes/x.md", text: "B 的最终版" }]);

    const local = await conflictedPair();
    expect((await resolveConflictWithLocal(local.b, "notes/x.md")).ok).toBe(true);
    expect(local.backendB.history).toEqual([{ path: "notes/x.md", text: "A 的版本" }]);
  });

  it("一边删一边改：被删掉的那份改动同样留下；没有东西被放弃时不存", async () => {
    const keepDeletion = await deletedPair("remote");
    expect((await resolveConflictWithRemote(keepDeletion.b, "notes/x.md")).ok).toBe(true);
    expect(keepDeletion.backendB.snapshot()["notes/x.md"]).toBeUndefined();
    expect(keepDeletion.backendB.history).toEqual([{ path: "notes/x.md", text: "B 改过" }]);

    const pushDeletion = await deletedPair("local");
    expect((await resolveConflictWithLocal(pushDeletion.b, "notes/x.md")).ok).toBe(true);
    expect(await pushDeletion.provider.read(idForPath("notes/x.md"))).toBeNull();
    expect(pushDeletion.backendB.history).toEqual([{ path: "notes/x.md", text: "A 改过" }]);

    // 选了还在的那一边：另一边本来就没有内容。
    const restored = await deletedPair("local");
    expect((await resolveConflictWithRemote(restored.b, "notes/x.md")).ok).toBe(true);
    expect(restored.backendB.snapshot()["notes/x.md"]).toBe("A 改过");
    expect(restored.backendB.history).toEqual([]);
  });

  it("历史写不进去 ⇒ 不裁决：四条路都报错，两边内容和待裁决标记原样不动", async () => {
    const cases = [
      { setup: conflictedPair, resolve: resolveConflictWithRemote },
      { setup: conflictedPair, resolve: resolveConflictWithLocal },
      { setup: () => deletedPair("remote"), resolve: resolveConflictWithRemote },
      { setup: () => deletedPair("local"), resolve: resolveConflictWithLocal },
    ];
    for (const { setup, resolve } of cases) {
      const { b, backendB } = await setup();
      const diskBefore = backendB.snapshot();
      const remoteBefore = await b.provider.read(idForPath("notes/x.md"));
      backendB.saveDiscarded = async () => {
        throw new Error("磁盘满了");
      };
      await expect(resolve(b, "notes/x.md")).rejects.toThrow("没有裁决：磁盘满了");
      expect(backendB.snapshot()).toEqual(diskBefore);
      expect(await b.provider.read(idForPath("notes/x.md"))).toEqual(remoteBefore);
      expect(b.ledger.files["notes/x.md"]?.pendingConflict).toBeDefined();
    }
  });

  it("本机那份在、却读不出来 ⇒ 不当成「没有」，不覆盖", async () => {
    const { b, backendB } = await conflictedPair();
    const read = backendB.read.bind(backendB);
    let broken = true;
    backendB.read = async (path) => {
      if (broken) {
        broken = false;
        throw new Error("文件被占用");
      }
      return read(path);
    };
    await expect(resolveConflictWithRemote(b, "notes/x.md")).rejects.toThrow("文件被占用");
    expect(backendB.snapshot()["notes/x.md"]).toBe("B 的最终版");
    expect(backendB.history).toEqual([]);
  });

  it("存完历史、覆盖远端之前远端又变了 ⇒ 新的那一版也先进历史再覆盖", async () => {
    const { a, b, backendA, backendB } = await conflictedPair();
    const save = backendB.saveDiscarded!.bind(backendB);
    let raced = false;
    backendB.saveDiscarded = async (path, bytes) => {
      await save(path, bytes);
      if (raced) return;
      raced = true;
      await backendA.write("notes/x.md", bytesOf("A 又改了"));
      await a.syncNow();
    };
    expect((await resolveConflictWithLocal(b, "notes/x.md")).ok).toBe(true);
    expect(await providerReadText(b, "notes/x.md")).toBe("B 的最终版");
    expect(backendB.history.map((item) => item.text)).toEqual(["A 的版本", "A 又改了"]);
  });
});

async function providerReadText(session: SyncSession, path: string): Promise<string> {
  const remote = await session.provider.read(session.deps.didOf(path));
  expect(remote).not.toBeNull();
  return new TextDecoder().decode(remote!.bytes);
}

/* ============================================================================
   预览：读两边的正文（只读，绝不改任何东西）
   ============================================================================ */

describe("previewConflict", () => {
  it("★ 读出本机与远端两份正文，且**不改**任何一侧", async () => {
    /*
     * 这是「先看见、再决定」的数据来源。把读和写混在一起，就会出现
     * 「点一下对比顺手把远端覆盖了」这种事故 —— 所以这一条要钉死「只读」。
     */
    const provider = createMemoryProvider();
    const bytes = new TextEncoder().encode("远端的版本\n");
    const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
    const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    provider.seed(idForPath("笔记.md"), hash, bytes);

    const backend = memoryBackend({ "笔记.md": "本机的版本\n" });
    const session = sessionFor(backend, provider);

    const preview = await previewConflict(session, "笔记.md");
    expect(preview.local).toBe("本机的版本\n");
    expect(preview.remote).toBe("远端的版本\n");
    expect(preview.formattingOnly).toBe(false);
    // 只读：本地与远端都还在。
    expect(backend.snapshot()["笔记.md"]).toBe("本机的版本\n");
    expect((await provider.read(idForPath("笔记.md")))?.bytes).toEqual(bytes);
  });

  it("两边只差换行符 ⇒ 标记 formattingOnly（界面据此说「仅格式不同」）", async () => {
    const provider = createMemoryProvider();
    const remoteBytes = new TextEncoder().encode("第一行\n第二行\n");
    const digest = await crypto.subtle.digest("SHA-256", remoteBytes as unknown as ArrayBuffer);
    const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    provider.seed(idForPath("笔记.md"), hash, remoteBytes);

    const backend = memoryBackend({ "笔记.md": "第一行\r\n第二行\r\n" });
    const preview = await previewConflict(sessionFor(backend, provider), "笔记.md");
    expect(preview.formattingOnly).toBe(true);
  });

  it("远端已经没有这一条 ⇒ remote 为 null（界面如实说，而不是显示空白）", async () => {
    const provider = createMemoryProvider();
    const backend = memoryBackend({ "笔记.md": "还在\n" });
    const preview = await previewConflict(sessionFor(backend, provider), "笔记.md");
    expect(preview.local).toBe("还在\n");
    expect(preview.remote).toBeNull();
    expect(preview.formattingOnly).toBe(false);
  });
});

describe("★ M8 · E2EE 下冲突预览必须是明文", () => {
  const NOTEBOOK_KEY = new Uint8Array(32).fill(9);

  function e2eeSession(backend: SyncFileBackend, provider: ReturnType<typeof createMemoryProvider>): SyncSession {
    return createSyncSession({
      config: { enabled: true, baseUrl: "memory://", notebookId: NOTEBOOK, cryptoMode: "user-key", accountRef: "a" },
      ledger: createSyncLedger({ baseUrl: "memory://", notebookId: NOTEBOOK, cryptoMode: "user-key", protocolVersion: 1 }),
      provider,
      backend,
      notebookId: NOTEBOOK,
      notebookKey: NOTEBOOK_KEY,
    });
  }

  it("两边都给出**明文**（以前两边都是密文 ⇒ 解码失败 ⇒ 预览全空）", async () => {
    const provider = createMemoryProvider({ cryptoMode: "user-key" });
    const backendA = memoryBackend({ "notes/x.md": "base" });
    const a = e2eeSession(backendA, provider);
    await a.syncNow();

    /*
     * B 从**同一份起点**开始（E2EE 下新设备需要 did↔path 映射才能拉，空的 B 反查不到路径）。
     * 先跑一轮让它记下基线，之后再两边各改。
     */
    const backendB = memoryBackend({ "notes/x.md": "base" });
    const b = e2eeSession(backendB, provider);
    await b.syncNow();

    // 两边各改（都直接写**明文**到磁盘 —— E2EE 下磁盘上本来就是明文）。
    await backendA.write("notes/x.md", new TextEncoder().encode("A 的版本"));
    await backendB.write("notes/x.md", new TextEncoder().encode("B 的最终版"));
    await a.syncNow();
    const conflicted = await b.syncNow();
    expect(conflicted!.conflicts.length + conflicted!.pushConflicts.length).toBeGreaterThan(0);

    const preview = await previewConflict(b, "notes/x.md");
    expect(preview.local).toBe("B 的最终版");
    expect(preview.remote).toBe("A 的版本");

    // 放弃的远端那份进历史时也必须是明文，否则历史里是一份谁都读不了的密文。
    expect((await resolveConflictWithLocal(b, "notes/x.md")).ok).toBe(true);
    expect(backendB.history).toEqual([{ path: "notes/x.md", text: "A 的版本" }]);
  });
});

describe("★ 大小写折叠冲突不能被自动裁决", () => {
  it("点「用我的 / 用远端」也只返回改名提示，两边内容都不动", async () => {
    const provider = createMemoryProvider();
    const upper = new TextEncoder().encode("UPPER");
    const lower = new TextEncoder().encode("lower");
    provider.seed(idForPath("README.md"), "upper-hash", upper);
    provider.seed(idForPath("readme.md"), "lower-hash", lower);
    const session = sessionFor(memoryBackend({}), provider);

    const synced = await session.syncNow();
    expect(synced!.conflicts.map((item) => item.kind)).toEqual([
      "case-fold-collision",
      "case-fold-collision",
    ]);

    const keepLocal = await resolveConflictWithLocal(session, "README.md");
    const keepRemote = await resolveConflictWithRemote(session, "README.md");
    expect(keepLocal.ok).toBe(false);
    expect(keepRemote.ok).toBe(false);
    expect(keepLocal.error).toContain("改名");
    expect(keepRemote.error).toContain("改名");
    expect((await provider.read(idForPath("README.md")))?.bytes).toEqual(upper);
    expect((await provider.read(idForPath("readme.md")))?.bytes).toEqual(lower);
  });
});
