/**
 * 离开页面（刷新、关掉、点到别处）时的暂存处。
 *
 * 写文件是异步的，页面没了就中断；`localStorage` 是同步的，来得及。每一条各占一个键，
 * 几个标签页一起关也不会互相盖掉。笔记本状态见 `unsavedMeta.ts`，笔记正文见 `unsavedNotes.ts`。
 */

import { uid } from "../lib/utils";

/** 站点存储可能被禁用（连读属性都抛）：界面另有提示（`ui.ts` 的 `storageBlockedReason`）。 */
export function leaveStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** 新的一条的键。`prefix` 分种类，再按笔记本分。 */
export function newStashKey(prefix: string, workspaceId: string): string {
  return `${prefix}${workspaceId}.${uid()}`;
}

/** 这个笔记本的这一类暂存，先存的在前。 */
export function readStash<T extends { savedAt: number }>(prefix: string, workspaceId: string): T[] {
  const store = leaveStorage();
  if (!store) return [];
  const found: T[] = [];
  for (let index = 0; index < store.length; index += 1) {
    const key = store.key(index);
    if (key?.startsWith(`${prefix}${workspaceId}.`)) found.push(JSON.parse(store.getItem(key)!) as T);
  }
  return found.sort((a, b) => a.savedAt - b.savedAt);
}

export function dropStash(key: string): void {
  leaveStorage()?.removeItem(key);
}
