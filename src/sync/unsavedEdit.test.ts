/** `keepUnsavedEdit` 里从应用层走不到（或很难凑出来）的几条分支；完整流程见 `appSync.unsavedEdit.test.ts`。 */
import { describe, expect, it } from "vitest";
import { createMemoryProvider } from "./providers/memory";
import { createSyncSession } from "./session";
import { createSyncLedger } from "./state";
import { keepUnsavedEdit } from "./unsavedEdit";
import type { UnsavedEdit } from "./mode";
import type { SyncFileBackend } from "./workspaceFiles";

const NOTEBOOK = "11111111-2222-4333-8444-555555555555";

async function setup(files: Record<string, string>) {
  const store = new Map(Object.entries(files));
  const history: string[] = [];
  const backend: SyncFileBackend = {
    list: async () => [...store.keys()].map((path) => ({ path, isDir: false })),
    read: async (path) => new TextEncoder().encode(store.get(path)!),
    write: async (path, bytes) => void store.set(path, new TextDecoder().decode(bytes)),
    remove: async (path) => void store.delete(path),
    trash: async (path) => (store.delete(path), `.opennote/trash/${path}`),
    saveDiscarded: async (_path, bytes) => void history.push(new TextDecoder().decode(bytes)),
  };
  const session = createSyncSession({
    config: { enabled: true, baseUrl: "memory://", notebookId: NOTEBOOK, cryptoMode: "none", accountRef: "a" },
    ledger: createSyncLedger({ baseUrl: "memory://", notebookId: NOTEBOOK, cryptoMode: "none", protocolVersion: 1 }),
    provider: createMemoryProvider(),
    backend,
    notebookId: NOTEBOOK,
    gitignoreText: "草稿/\n",
  });
  await session.syncNow();
  const edit = (path: string, content: string, overrides: Partial<UnsavedEdit> = {}): UnsavedEdit => ({
    path,
    compare: async () => ({ content, disk: store.get(path) ?? null }),
    write: async (text) => {
      store.set(path, text);
      return true;
    },
    backup: async () => undefined,
    ...overrides,
  });
  return { session, store, history, edit };
}
const persist = async (): Promise<void> => undefined;

describe("keepUnsavedEdit", () => {
  it("被忽略的路径不归同步管 ⇒ 交回「磁盘赢」，账本不动", async () => {
    const { session, edit } = await setup({ "草稿/a.md": "磁盘" });
    expect(await keepUnsavedEdit(session, edit("草稿/a.md", "编辑器"), { persist })).toBe("disk-wins");
    expect(session.ledger.files).toEqual({});
  });

  it("写盘前笔记已经不在这个名字上了 ⇒ 不留下一条没有笔记的冲突", async () => {
    const { session, store, edit } = await setup({ "a.md": "磁盘" });
    const before = structuredClone(session.ledger.files["a.md"]);
    expect(await keepUnsavedEdit(session, edit("a.md", "编辑器", { write: async () => false }), { persist })).toBe("settled");
    expect(session.ledger.files["a.md"]).toEqual(before);
    expect(store.get("a.md")).toBe("磁盘");
  });

  it("账本写不进磁盘 ⇒ 抛错，笔记不写（否则下次打开会把本机版静默推上去）", async () => {
    const { session, store, edit } = await setup({ "a.md": "磁盘" });
    const failing = async (): Promise<void> => { throw new Error("ENOSPC"); };
    await expect(keepUnsavedEdit(session, edit("a.md", "编辑器"), { persist: failing })).rejects.toThrow("ENOSPC");
    expect(session.ledger.files["a.md"]?.pendingConflict).toBeUndefined();
    expect(store.get("a.md")).toBe("磁盘");
  });

  it("已经有一条没裁决的冲突，磁盘又出现第三版 ⇒ 第三版进历史，原来那条冲突的远端一侧不变", async () => {
    const { session, store, history, edit } = await setup({ "a.md": "磁盘" });
    await keepUnsavedEdit(session, edit("a.md", "编辑器一"), { persist });
    const remoteId = session.ledger.files["a.md"]!.pendingConflict!.remoteId;
    store.set("a.md", "第三版");
    expect(await keepUnsavedEdit(session, edit("a.md", "编辑器二"), { persist })).toBe("kept");
    expect(history).toEqual(["第三版"]);
    expect(store.get("a.md")).toBe("编辑器二");
    expect(session.ledger.files["a.md"]!.pendingConflict).toMatchObject({ kind: "both-modified", remoteId });
  });
});
