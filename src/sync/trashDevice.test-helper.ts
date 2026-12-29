/**
 * 测试用：一台设备 = **真磁盘**（临时目录）+ 生产用的文件适配层和会话，远端共用一个内存 provider。明文、加密都行。
 */
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CryptoMode } from "../../shared/contract";
import { createNodeFsBackend } from "../data/nodeFsBackend";
import { HISTORY_DIR, TRASH_DIR } from "../fs/paths";
import type { FileSystemBackend } from "../fs/types";
import { observeWrites } from "../fs/writeObserver";
import { deriveNotebookKey } from "./accountKey";
import { createBackendSyncFiles } from "./backendFiles";
import { derivePathMapKey } from "./crypto";
import { createMemoryCursorStore } from "./cursor";
import { createIgnoreRules, shouldSkipEntry } from "./ignore";
import type { MemoryProvider } from "./providers/memory";
import { createSyncSession } from "./session";
import { createSyncLedger } from "./state";

export const NOTEBOOK = "11111111-2222-4333-8444-555555555555";
export const ENC_ROOT = Uint8Array.from({ length: 32 }, (_, index) => index);

const roots: string[] = [];
/** `afterEach` 里调：删掉这个用例建的临时目录。 */
export async function removeDisks(): Promise<void> {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
}

/** 一块空的真磁盘。与桌面端主进程同一套语义：移动的目标已存在就拒绝。 */
export async function realDisk() {
  const root = await fs.mkdtemp(join(tmpdir(), "opennote-trash-"));
  roots.push(root);
  const raw = createNodeFsBackend(root);
  const disk: FileSystemBackend = observeWrites({
    ...raw,
    move: async (from, to) => {
      if (await raw.exists(to)) throw new Error(`目标路径已存在：${to}`);
      await raw.move(from, to);
    },
  });
  const walk = async (dir: string): Promise<string[]> => {
    const out: string[] = [];
    if (!(await raw.exists(dir))) return out;
    for (const entry of await raw.list(dir)) {
      const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
      if (entry.kind === "directory") out.push(...(await walk(path)));
      else out.push(path);
    }
    return out.sort();
  };
  return {
    disk,
    write: (path: string, text: string) => raw.writeText(path, text),
    read: (path: string) => raw.readText(path),
    remove: (path: string) => fs.rm(join(root, path)),
    rename: (from: string, to: string) => raw.move(from, to),
    /** 笔记本里的文件（不含 `.opennote/`）。 */
    files: async () => (await walk("")).filter((path) => !path.startsWith(".opennote/")),
    /** 回收站：里面的路径（去掉 `.opennote/trash/`）→ 内容。 */
    trash: async () => Object.fromEntries(await Promise.all((await walk(TRASH_DIR)).map(async (path) => [path.slice(TRASH_DIR.length + 1), await raw.readText(path)]))),
    /** 这一篇的每一份历史的内容（`path` 可以是回收站里的）。 */
    history: async (path: string) => Promise.all((await walk(`${HISTORY_DIR}/${path}`)).map((item) => raw.readText(item))),
    seedHistory: (path: string, text: string) => raw.writeText(`${HISTORY_DIR}/${path}/2026-01-01-00-00-00.000-auto.md`, text),
  };
}

export async function device(provider: MemoryProvider, cryptoMode: CryptoMode) {
  const files = await realDisk();
  const rules = createIgnoreRules("");
  const ledger = createSyncLedger({ baseUrl: "memory://", notebookId: NOTEBOOK, cryptoMode, protocolVersion: 2 });
  const session = createSyncSession({
    config: { enabled: true, baseUrl: "memory://", notebookId: NOTEBOOK, cryptoMode, accountRef: "a" },
    ledger,
    provider,
    backend: createBackendSyncFiles({ backend: files.disk, skipDir: (path) => shouldSkipEntry(rules, path, true) }),
    rules,
    notebookId: NOTEBOOK,
    cursorStore: createMemoryCursorStore(),
    ...(cryptoMode === "none" ? {} : { notebookKey: deriveNotebookKey(ENC_ROOT, NOTEBOOK), pathMapKey: derivePathMapKey(ENC_ROOT) }),
  });
  return {
    ...files,
    ledger,
    session,
    async sync() {
      const result = await session.syncNow();
      if (result === null) throw new Error(`同步失败：${JSON.stringify(session.status())}`);
      return result;
    },
  };
}
export type Device = Awaited<ReturnType<typeof device>>;
