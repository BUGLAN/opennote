/**
 * 删除保护：拦下来的要一直记着、能确认、能恢复；文件夹改名不算删除。
 *
 * 用两台设备跑真的同步会话（memory provider + 增量游标）。游标必须带上：
 * 拉取侧的老毛病就是「拦下之后游标越过了那批墓碑，以后再也不提」，全树比对测不出来。
 */
import { describe, expect, it } from "vitest";
import { deriveNotebookKey } from "./accountKey";
import { derivePathMapKey } from "./crypto";
import { createMemoryCursorStore } from "./cursor";
import { decideDeletions, settlePendingDeletions, undecidedDeletions } from "./deletionGuard";
import { createMemoryProvider, type MemoryProvider } from "./providers/memory";
import { SyncProviderError } from "./provider-types";
import { createSyncSession } from "./session";
import { createSyncLedger, type DeletionSide } from "./state";
import type { LocalEntry, SyncFileBackend } from "./workspaceFiles";

const NOTEBOOK = "11111111-2222-4333-8444-555555555555";

function device(provider: MemoryProvider, encRoot?: Uint8Array) {
  const disk = new Map<string, Uint8Array>();
  /** 这些文件读不出、也写不进（没有权限）。 */
  const broken = new Set<string>();
  const backend: SyncFileBackend = {
    async list(): Promise<LocalEntry[]> {
      return [...disk.keys()].map((path) => ({ path, isDir: false }));
    },
    async read(path) {
      if (broken.has(path)) throw new Error("EACCES");
      const bytes = disk.get(path);
      if (bytes === undefined) throw new Error(`没有这个文件：${path}`);
      return bytes;
    },
    async write(path, bytes) {
      if (broken.has(path)) throw new Error("EACCES");
      disk.set(path, bytes);
    },
    async remove(path) {
      disk.delete(path);
    },
    async trash(path) {
      disk.delete(path);
      return `.opennote/trash/${path}`;
    },
  };
  const cryptoMode = encRoot === undefined ? ("none" as const) : ("user-key" as const);
  const ledger = createSyncLedger({ baseUrl: "memory://", notebookId: NOTEBOOK, cryptoMode, protocolVersion: 2 });
  const session = createSyncSession({
    config: { enabled: true, baseUrl: "memory://", notebookId: NOTEBOOK, cryptoMode, accountRef: "a" },
    ledger,
    provider,
    backend,
    notebookId: NOTEBOOK,
    cursorStore: createMemoryCursorStore(),
    ...(encRoot === undefined ? {} : { notebookKey: deriveNotebookKey(encRoot, NOTEBOOK), pathMapKey: derivePathMapKey(encRoot) }),
  });
  return {
    disk,
    broken,
    ledger,
    session,
    write: (path: string, text: string) => void disk.set(path, new TextEncoder().encode(text)),
    read: (path: string) => (disk.has(path) ? new TextDecoder().decode(disk.get(path)) : null),
    move(from: string, to: string) {
      disk.set(to, disk.get(from)!);
      disk.delete(from);
    },
    files: () => [...disk.keys()].sort(),
    pending: (side: DeletionSide) => undecidedDeletions(ledger).filter((item) => item.side === side).map((item) => item.path),
    async sync() {
      const result = await session.syncNow();
      if (result === null) throw new Error(`同步失败：${JSON.stringify(session.status())}`);
      return result;
    },
  };
}

const names = (dir: string, count: number): string[] => Array.from({ length: count }, (_, i) => `${dir}/${String(i).padStart(2, "0")}.md`);

/** 两台已经一致的设备：`项目/` 25 篇（会被动的）+ `其它/` 35 篇。阈值是 20。 */
async function pair(encRoot?: Uint8Array) {
  const provider = createMemoryProvider();
  const a = device(provider, encRoot);
  const b = device(provider, encRoot);
  for (const path of [...names("项目", 25), ...names("其它", 35)]) a.write(path, `# ${path}`);
  await a.sync();
  await b.sync();
  expect(b.files()).toEqual(a.files());
  return { provider, a, b };
}

describe("改名不算删除", () => {
  it("60 篇的笔记本给 25 篇的文件夹改名 ⇒ 不拦，另一台直接收敛", async () => {
    const { a, b } = await pair();
    for (const path of names("项目", 25)) a.move(path, path.replace("项目/", "项目-归档/"));
    expect((await a.sync()).blockedDeletes).toBe(0);
    expect((await b.sync()).blockedDeletes).toBe(0);
    expect(b.files()).toEqual(a.files());
    expect(b.files()).toHaveLength(60);
    expect(a.ledger.pendingDeletions).toBeUndefined();
    expect(b.ledger.pendingDeletions).toBeUndefined();
  });

  it("新增和删除分两轮才到（对方还没推完就来了信号）⇒ 照样认得出是改名", async () => {
    const { a, b } = await pair();
    for (const path of names("项目", 25)) a.write(path.replace("项目/", "项目-归档/"), a.read(path)!);
    await a.sync();
    await b.sync();
    for (const path of names("项目", 25)) a.disk.delete(path);
    expect((await a.sync()).blockedDeletes).toBe(0);
    expect((await b.sync()).blockedDeletes).toBe(0);
    expect(b.files()).toEqual(a.files());
  });

  it("改名的同时真的删了一批 ⇒ 只拦真删的，改名照走", async () => {
    const { a } = await pair();
    for (const path of names("项目", 25)) a.move(path, path.replace("项目/", "项目-归档/"));
    const gone = names("其它", 22);
    for (const path of gone) a.disk.delete(path);
    const result = await a.sync();
    expect(result.remoteDeleted).toBe(25);
    expect(a.pending("push")).toEqual(gone);
  });

  it("删掉一堆内容相同的文件、只新增了一篇一样的 ⇒ 只抵一条，其余照拦", async () => {
    const provider = createMemoryProvider();
    const a = device(provider);
    for (const path of names("空白", 30)) a.write(path, "");
    await a.sync();
    for (const path of names("空白", 30)) a.disk.delete(path);
    a.write("新的空白.md", "");
    expect((await a.sync()).blockedDeletes).toBe(29);
  });

  it("删掉的是后来复制出来的那份副本 ⇒ 仍算删除（原件比它旧，不是改名的去处）", async () => {
    const { a } = await pair();
    for (const path of names("项目", 25)) a.write(path.replace("项目/", "副本/"), a.read(path)!);
    await a.sync();
    for (const path of names("副本", 25)) a.disk.delete(path);
    expect((await a.sync()).blockedDeletes).toBe(25);
  });
});

describe("远端删了一大批（另一台分几次删的，这台一直离线）", () => {
  async function held() {
    const world = await pair();
    const gone = names("项目", 25);
    for (let i = 0; i < 25; i += 5) {
      for (const path of gone.slice(i, i + 5)) world.a.disk.delete(path);
      await world.a.sync();
    }
    expect((await world.b.sync()).blockedDeletes).toBe(25);
    return { ...world, gone };
  }

  it("之后每一轮都还记着，不管远端有没有别的变化", async () => {
    const { a, b, gone } = await held();
    await b.sync();
    expect(b.pending("pull")).toEqual(gone);
    a.write("其它/00.md", "改了一下");
    await a.sync();
    await b.sync();
    expect(b.read("其它/00.md")).toBe("改了一下");
    expect(b.pending("pull")).toEqual(gone);
    expect(b.files()).toHaveLength(60);
  });

  it("确认删除 ⇒ 两端一致", async () => {
    const { a, b, gone } = await held();
    decideDeletions(b.ledger, "pull", gone, "delete");
    expect((await b.sync()).deleted).toBe(25);
    expect(b.files()).toEqual(a.files());
    expect(b.ledger.pendingDeletions).toBeUndefined();
  });

  it("恢复这些文件 ⇒ 重新传上去，另一台拿回来，之后不再拦", async () => {
    const { a, b, gone } = await held();
    decideDeletions(b.ledger, "pull", gone, "restore");
    expect((await b.sync()).pushed).toBe(25);
    await a.sync();
    expect(a.files()).toHaveLength(60);
    expect(a.files()).toEqual(b.files());
    for (const one of [a, b, a, b]) expect((await one.sync()).blockedDeletes).toBe(0);
    expect(b.ledger.pendingDeletions).toBeUndefined();
  });

  it("等确认期间改了其中一篇 ⇒ 变成冲突，确认删除也不会删掉它", async () => {
    const { b, gone } = await held();
    b.write(gone[0]!, "这台又改了");
    const result = await b.sync();
    expect(result.conflicts).toEqual([expect.objectContaining({ path: gone[0], kind: "deleted-remotely-modified-locally", remoteId: null })]);
    decideDeletions(b.ledger, "pull", gone, "delete");
    await b.sync();
    expect(b.read(gone[0]!)).toBe("这台又改了");
    expect(b.files()).toHaveLength(36);
  });

  it("等确认期间有一篇读不出来 ⇒ 不当成已经删了，还在名单里", async () => {
    const { b, gone } = await held();
    b.broken.add(gone[0]!);
    await b.sync();
    expect(b.pending("pull")).toEqual(gone);
    b.broken.clear();
    decideDeletions(b.ledger, "pull", gone, "delete");
    expect((await b.sync()).deleted).toBe(25);
  });

  it("等确认期间手动删掉几篇，剩下的降到阈值以下 ⇒ 仍然等确认；已经删掉的不再发请求", async () => {
    const { b, gone } = await held();
    for (const path of gone.slice(0, 10)) b.disk.delete(path);
    const result = await b.sync();
    expect(result.deleted).toBe(0);
    expect(result.remoteDeleted).toBe(0);
    expect(b.pending("pull")).toEqual(gone.slice(10));
  });
});

describe("本机删了一大批", () => {
  async function held(encRoot?: Uint8Array) {
    const world = await pair(encRoot);
    const gone = names("项目", 25);
    for (const path of gone) world.a.disk.delete(path);
    expect((await world.a.sync()).blockedDeletes).toBe(25);
    expect(world.a.pending("push")).toEqual(gone);
    return { ...world, gone };
  }

  it("确认删除 ⇒ 远端删掉；另一台也先问一次，确认后两端一致", async () => {
    const { a, b, gone } = await held();
    decideDeletions(a.ledger, "push", gone, "delete");
    expect((await a.sync()).remoteDeleted).toBe(25);
    expect(a.ledger.pendingDeletions).toBeUndefined();
    await b.sync();
    decideDeletions(b.ledger, "pull", b.pending("pull"), "delete");
    await b.sync();
    expect(b.files()).toEqual(a.files());
    expect(b.files()).toHaveLength(35);
  });

  it.each([
    ["明文", undefined],
    ["端到端加密", new Uint8Array(32).fill(7)],
  ])("恢复这些文件 ⇒ 从远端拉回来，之后不再拦（%s）", async (_mode, encRoot) => {
    const { a, b, gone } = await held(encRoot);
    decideDeletions(a.ledger, "push", gone, "restore");
    expect((await a.sync()).pulled).toBe(25);
    expect(a.files()).toEqual(b.files());
    expect(a.read(gone[3]!)).toBe(`# ${gone[3]}`);
    for (const one of [a, b, a]) expect((await one.sync()).blockedDeletes).toBe(0);
    expect(a.ledger.pendingDeletions).toBeUndefined();
  });

  it("恢复时有一篇没写进本机 ⇒ 只留它，下一轮接着恢复", async () => {
    const { a, b, gone } = await held();
    decideDeletions(a.ledger, "push", gone, "restore");
    a.broken.add(gone[0]!);
    expect((await a.sync()).pulled).toBe(24);
    a.broken.clear();
    expect((await a.sync()).pulled).toBe(1);
    expect(a.files()).toEqual(b.files());
    expect(a.ledger.pendingDeletions).toBeUndefined();
  });

  it("等确认期间又删了一篇 ⇒ 一起等；只确认看到的那批时，新的那篇单独判断", async () => {
    const { a, gone } = await held();
    a.disk.delete("其它/00.md");
    await a.sync();
    expect(a.pending("push")).toHaveLength(26);
    decideDeletions(a.ledger, "push", gone, "delete");
    expect((await a.sync()).remoteDeleted).toBe(25);
    expect(a.pending("push")).toEqual(["其它/00.md"]);
  });

  it("只有没确认的删除 ⇒ 不算「有改动要推」；点了确认还没执行 ⇒ 算", async () => {
    const { a, gone } = await held();
    expect(await a.session.hasLocalChanges()).toBe(false);
    decideDeletions(a.ledger, "push", gone, "delete");
    expect(await a.session.hasLocalChanges()).toBe(true);
  });

  it("点了确认但这一轮断网 ⇒ 决定还在，下一轮照做", async () => {
    const { a, provider, gone } = await held();
    decideDeletions(a.ledger, "push", gone, "delete");
    const real = provider.delete;
    provider.delete = async () => {
      throw new SyncProviderError("network", "断网");
    };
    expect(await a.session.syncNow()).toBeNull();
    provider.delete = real;
    expect((await a.sync()).remoteDeleted).toBe(25);
  });
});

describe("收尾", () => {
  it("同步进行中点的决定，不被这一轮的收尾盖掉", () => {
    const ledger = createSyncLedger({ baseUrl: "memory://", notebookId: NOTEBOOK, cryptoMode: "none", protocolVersion: 2 });
    ledger.pendingDeletions = [{ side: "push", path: "a.md" }];
    decideDeletions(ledger, "push", ["a.md"], "restore");
    settlePendingDeletions(ledger, { held: { push: ["a.md", "b.md"], pull: [] }, unfinished: { push: [], pull: [] }, restoreAgain: [], unknown: () => false });
    expect(ledger.pendingDeletions).toEqual([
      { side: "push", path: "a.md", decision: "restore" },
      { side: "push", path: "b.md" },
    ]);
  });

  it("远端删除在本机失败一次 ⇒ 记着，下一轮补删", async () => {
    const { a, b } = await pair();
    a.disk.delete("其它/00.md");
    await a.sync();
    const real = b.session.deps.removeLocal;
    b.session.deps.removeLocal = async () => {
      throw new Error("EBUSY");
    };
    await b.sync();
    b.session.deps.removeLocal = real;
    expect(undecidedDeletions(b.ledger)).toEqual([]);
    expect((await b.sync()).deleted).toBe(1);
    expect(b.files()).toEqual(a.files());
  });
});
