import { extName, joinPath, parentPath } from "./paths";
import type { FileSystemBackend } from "./types";

/**
 * 只改大小写的改名：先挪到一个隐藏的临时名，再挪到新名（D07）。
 *
 * 不能直接 `move(from, to)`：大小写不敏感的磁盘上目标「已经存在」（就是它自己），
 * 各后端要么拒绝、要么什么都不做。库层的重命名与同步落盘共用这一份。
 */
export async function moveCaseOnly(target: FileSystemBackend, from: string, to: string, temp = caseMoveTempPath(from)): Promise<void> {
  await target.move(from, temp);
  try {
    await target.move(temp, to);
  } catch (error) {
    await target.move(temp, from).catch(() => undefined);
    throw error;
  }
}

/** 中转用的隐藏名（与 `from` 同目录）。要按路径静默写入通知的调用方得先知道它。 */
export function caseMoveTempPath(from: string): string {
  const token = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  return joinPath(parentPath(from), `.opennote-tmp-${token}${extName(from)}`);
}
