/**
 * 测试用：走生产接线 `attachWorkspaceSync` 的一台设备，磁盘和远端都在内存里。
 */
import type { EntryInfo, FileSystemBackend } from "../fs/types";
import { attachWorkspaceSync, type AttachWorkspaceSyncOptions } from "./attach";
import type { SyncProvider } from "./provider-types";
import { createSyncLedger, readSyncLedger } from "./state";

export const NOTEBOOK = "11111111-2222-4333-8444-555555555555";
export const BASE = "https://notes.example.com";
export const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

export function memoryDisk(): { files: Map<string, Uint8Array>; backend: FileSystemBackend } {
  const files = new Map<string, Uint8Array>();
  const read = (path: string): Uint8Array => {
    const bytes = files.get(path);
    if (bytes === undefined) throw new Error(`没有 ${path}`);
    return bytes;
  };
  const backend = {
    kind: "node",
    label: "内存",
    canWrite: true,
    list: async (dir: string) => {
      const prefix = dir === "" ? "" : `${dir}/`;
      const out = new Map<string, EntryInfo>();
      for (const [path, bytes] of files) {
        if (!path.startsWith(prefix)) continue;
        const [name, ...rest] = path.slice(prefix.length).split("/");
        out.set(name!, { name: name!, kind: rest.length > 0 ? "directory" : "file", size: rest.length > 0 ? 0 : bytes.byteLength, mtimeMs: 0 });
      }
      return [...out.values()];
    },
    readText: async (path: string) => new TextDecoder().decode(read(path)),
    readBytes: async (path: string) => read(path),
    writeText: async (path: string, text: string) => void files.set(path, enc(text)),
    writeBytes: async (path: string, bytes: Uint8Array) => void files.set(path, bytes),
    mkdir: async () => undefined,
    remove: async (path: string) => void files.delete(path),
    move: async (from: string, to: string) => {
      if (files.has(to)) throw new Error(`目标路径已存在：${to}`);
      files.set(to, read(from));
      files.delete(from);
    },
    exists: async (path: string) => files.has(path) || [...files.keys()].some((name) => name.startsWith(`${path}/`)),
    stat: async (path: string) => (files.has(path) ? { size: read(path).byteLength, mtimeMs: 0 } : null),
  } as unknown as FileSystemBackend;
  return { files, backend };
}

export type Disk = ReturnType<typeof memoryDisk>;

/** 打开一次应用：账本从盘上读（没有就新建），游标沿用这台设备的。 */
export async function openApp(disk: Disk, provider: SyncProvider, extra: Partial<AttachWorkspaceSyncOptions> = {}) {
  const ledger = (await readSyncLedger(disk.backend)) ?? createSyncLedger({ baseUrl: BASE, notebookId: NOTEBOOK, cryptoMode: extra.record?.sync?.cryptoMode ?? "none", protocolVersion: 2 });
  const attached = await attachWorkspaceSync({
    record: { id: "w", name: "笔记", kind: "node", location: "/x", addedAt: 0, lastOpenedAt: 0, sync: { enabled: true, baseUrl: BASE, notebookId: NOTEBOOK, cryptoMode: "none", accountRef: "a" } },
    backend: disk.backend,
    ledger,
    authToken: "ons_x",
    provider: provider as never,
    realtime: false,
    ...extra,
  });
  if (!attached.ok) throw new Error(attached.message);
  const sync = async () => {
    const result = await attached.session.syncNow();
    return { result, conflicts: result === null ? null : [...result.conflicts, ...result.pushConflicts], status: attached.session.status() };
  };
  return { ledger, sync, session: attached.session };
}
