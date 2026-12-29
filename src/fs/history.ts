/**
 * 历史快照文件（`.opennote/history/<笔记路径>/<时间>-<原因>.<扩展名>`）的命名、清理、跟着笔记搬家，
 * 以及**同步层**的写入口。
 *
 * 库层（`data/library.ts`）自己写自动 / 手动 / 恢复前的快照；冲突裁决和远端删除发生在同步层，
 * 那里拿不到库层，却要写进同一个目录、用同一套命名，历史面板才认得出来 ——
 * 所以两边共用的部分放在这里。
 */
import type { SnapshotReason } from "../data/types";
import { HISTORY_DIR, extName, joinPath, parentPath, uniquePath } from "./paths";
import type { FileSystemBackend } from "./types";

/** 每篇最多留多少份。 */
export const SNAPSHOT_KEEP = 60;

/**
 * Milliseconds, not minutes: `formatStamp` stops at the minute, so two manual
 * snapshots inside the same minute used to share one name and the second one
 * silently replaced the first (D14).
 */
function snapshotStamp(at: number): string {
  const date = new Date(at);
  const pad = (value: number, width = 2): string => String(value).padStart(width, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-` +
    `${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
  );
}

/** 一个没被 `used` 占用的快照文件名（不含目录）；调用方负责把它记进 `used`。 */
export function snapshotFileName(notePath: string, reason: SnapshotReason, used: Set<string>): string {
  // 扩展名跟随源文件：画布的历史是 .canvas（别的历史工具能按扩展名认出它），
  // 笔记的历史保持 .md。extName 对无扩展名路径回退 ".md"（与 isMarkdownPath 家族一致）。
  const ext = extName(notePath) || ".md";
  return uniquePath(`${snapshotStamp(Date.now())}-${reason}${ext}`, used, { foldCase: true });
}

/** 只留最近的 `SNAPSHOT_KEEP` 份。目录必须已经存在（写完一份之后调）。 */
export async function pruneSnapshotFiles(target: FileSystemBackend, notePath: string): Promise<void> {
  const dir = joinPath(HISTORY_DIR, notePath);
  const files = (await target.list(dir)).filter((entry) => entry.kind === "file").sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const entry of files.slice(SNAPSHOT_KEEP)) {
    await target.remove(joinPath(dir, entry.name)).catch(() => undefined);
  }
}

/**
 * 冲突裁决前，把将被放弃的那一份**原样**（按字节，图片也行）存进这条路径的历史。
 *
 * 失败就抛：调用方据此**不裁决**，绝不能「没存上也照样覆盖」。
 */
export async function saveDiscardedVersion(target: FileSystemBackend, notePath: string, bytes: Uint8Array): Promise<void> {
  const dir = joinPath(HISTORY_DIR, notePath);
  const used = new Set<string>();
  let name = snapshotFileName(notePath, "conflict", used);
  while (await target.exists(joinPath(dir, name))) {
    used.add(name);
    name = snapshotFileName(notePath, "conflict", used);
  }
  await target.writeBytes(joinPath(dir, name), bytes);
  await pruneSnapshotFiles(target, notePath);
}

/**
 * Snapshot directories are keyed by the note's path, so a rename/move has to
 * take the directory along: otherwise the history is orphaned and a brand-new
 * note that reuses the old name inherits it — including a "restore" that would
 * paste somebody else's text into the new note (D15).
 *
 * Never throws: a rename that succeeded on disk must not be reported as failed
 * because its history could not follow.
 */
export async function moveHistory(target: FileSystemBackend, oldId: string, newId: string): Promise<void> {
  const from = joinPath(HISTORY_DIR, oldId);
  const to = joinPath(HISTORY_DIR, newId);
  if (from === to) return;
  try {
    if (!(await target.exists(from))) return;
    // A case-only rename points at the very same directory on a case-insensitive
    // disk, where `exists(to)` answers true for the source itself (D07).
    const caseOnly = from.toLowerCase() === to.toLowerCase();
    if (!caseOnly && (await target.exists(to))) {
      await mergeHistory(target, from, to);
      return;
    }
    await target.mkdir(parentPath(to)).catch(() => undefined);
    await target.move(from, to);
  } catch (error) {
    console.warn("[opennote] 历史快照未能跟随移动", oldId, error);
  }
}

/** Two history directories for one path (an older layout left one behind): keep both. */
async function mergeHistory(target: FileSystemBackend, from: string, to: string): Promise<void> {
  const entries = await target.list(from);
  const taken = new Set((await target.list(to)).map((entry) => entry.name));
  for (const entry of entries) {
    const name = uniquePath(entry.name, taken, { foldCase: true });
    taken.add(name);
    await target.move(joinPath(from, entry.name), joinPath(to, name)).catch(() => undefined);
  }
  await target.remove(from, { recursive: true }).catch(() => undefined);
}
