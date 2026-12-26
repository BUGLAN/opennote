/**
 * 历史快照文件（`.opennote/history/<笔记路径>/<时间>-<原因>.<扩展名>`）的命名、清理，
 * 以及**同步层**的写入口。
 *
 * 库层（`data/library.ts`）自己写自动 / 手动 / 恢复前的快照；冲突裁决发生在同步层，
 * 那里拿不到库层，却要写进同一个目录、用同一套命名，历史面板才认得出来 ——
 * 所以两边共用的部分放在这里。
 */
import type { SnapshotReason } from "../data/types";
import { HISTORY_DIR, extName, joinPath, uniquePath } from "./paths";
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
