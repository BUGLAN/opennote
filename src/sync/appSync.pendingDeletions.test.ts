/**
 * 删除保护拦下之后，应用层要让人看得见、点得动（以前引擎拦下、界面一个字都没有）。
 *
 * 走真的 `appSync` + `attach`，只把账号和远端换成替身。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRecord } from "../data/workspaces";
import type { EntryInfo, FileSystemBackend } from "../fs/types";
import { createMemoryProvider } from "./providers/memory";

const mocks = vi.hoisted(() => ({ provider: null as unknown }));
vi.mock("./account", () => ({
  createRemoteNotebook: async () => { throw new Error("用不到"); },
  currentCredentials: () => ({ server: "http://sync.test", token: "t", accountId: "x", email: "e", deviceName: "d" }),
  currentEncRoot: () => null,
  devicePlatform: () => "desktop",
  loadAccount: async () => undefined,
  onAccountChange: () => () => undefined,
  remoteNotebooks: async () => [],
  reportSessionProblem: () => undefined,
}));
vi.mock("./attach", async (original) => {
  const real = await original<typeof import("./attach")>();
  return {
    ...real,
    attachWorkspaceSync: (options: Parameters<typeof real.attachWorkspaceSync>[0]) =>
      real.attachWorkspaceSync({ ...options, provider: mocks.provider as never, realtime: false, deviceId: "0".repeat(32) }),
  };
});
vi.mock("../data/library", () => ({ applyExternalPaths: async () => undefined }));

import { closeWorkspaceSync, manualSync, openWorkspaceSync, resolvePendingDeletions, syncStatusBarInfo, syncUiStore } from "./appSync";
import { SYNC_META_FILE } from "./state";

function memoryDisk() {
  const files = new Map<string, Uint8Array>();
  const backend = {
    kind: "node",
    label: "内存",
    canWrite: true,
    async list(dir: string): Promise<EntryInfo[]> {
      const prefix = dir === "" ? "" : `${dir}/`;
      const out = new Map<string, EntryInfo>();
      for (const [path, bytes] of files) {
        if (!path.startsWith(prefix)) continue;
        const [name, ...rest] = path.slice(prefix.length).split("/");
        out.set(name!, { name: name!, kind: rest.length > 0 ? "directory" : "file", size: bytes.byteLength, mtimeMs: 1 } as EntryInfo);
      }
      return [...out.values()];
    },
    readText: async (path: string) => new TextDecoder().decode(files.get(path)!),
    readBytes: async (path: string) => files.get(path)!,
    writeText: async (path: string, text: string) => void files.set(path, new TextEncoder().encode(text)),
    writeBytes: async (path: string, bytes: Uint8Array) => void files.set(path, bytes),
    stat: async (path: string) => (files.has(path) ? { size: files.get(path)!.byteLength, mtimeMs: 1 } : null),
    mkdir: async () => undefined,
    exists: async (path: string) => files.has(path),
    remove: async (path: string) => void files.delete(path),
  } as unknown as FileSystemBackend;
  return { files, backend };
}

const record = {
  id: "w", name: "w", kind: "node", location: "/w", addedAt: 1, lastOpenedAt: 1,
  sync: { enabled: true, baseUrl: "http://sync.test", notebookId: "11111111-2222-4333-8444-555555555555", cryptoMode: "none", accountRef: "x" },
} as unknown as WorkspaceRecord;

const paths = Array.from({ length: 40 }, (_, i) => `项目/n${i}.md`);
/** 同步一轮并等它（以及它合并进去的那一轮）跑完。 */
async function sync(): Promise<void> {
  await manualSync();
  await settled();
}
const settled = () => vi.waitFor(() => expect(syncUiStore.get().status).toMatchObject({ phase: "idle", lastSyncedAt: expect.any(Number) }));
const bar = () => syncStatusBarInfo(syncUiStore.get(), true);

async function blocked() {
  const provider = createMemoryProvider();
  mocks.provider = provider;
  const { files, backend } = memoryDisk();
  for (const path of paths) files.set(path, new TextEncoder().encode(path));
  await openWorkspaceSync(record, backend);
  await sync();
  expect(bar()).toBeNull();
  for (const path of paths) files.delete(path);
  await sync();
  return { provider, files, backend };
}

afterEach(async () => {
  await closeWorkspaceSync();
});

describe("删除 40 篇被拦下", () => {
  it("状态栏说出来，关掉重开也还在；确认之后远端删掉、状态栏安静", async () => {
    const { provider, files, backend } = await blocked();
    expect(bar()?.label).toBe("40 篇删除待确认");

    await closeWorkspaceSync();
    expect(syncUiStore.get().pendingDeletions).toEqual([]);
    await openWorkspaceSync(record, backend);
    expect(syncUiStore.get().pendingDeletions).toHaveLength(40);

    await resolvePendingDeletions("push", paths, "delete");
    await settled();
    expect((await provider.tree()).entries).toHaveLength(0);
    expect(bar()).toBeNull();
    await closeWorkspaceSync();
    expect(new TextDecoder().decode(files.get(SYNC_META_FILE)!)).not.toContain("pendingDeletions");
  });

  it("恢复 ⇒ 文件回到磁盘，再同步也不再提", async () => {
    const { files } = await blocked();
    await resolvePendingDeletions("push", paths, "restore");
    await settled();
    expect(paths.every((path) => files.has(path))).toBe(true);
    await sync();
    expect(bar()).toBeNull();
  });
});
