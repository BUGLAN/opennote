/**
 * 离开页面时还没写进 `.opennote/state.json` 的改动（星标、展开的文件夹、画布视口……）。
 *
 * 离开时暂存（`leaveStash.ts`），之后谁先打开或落盘这个笔记本，谁就把它叠到磁盘那一版上，写好了再删。
 */

import { dropStash, leaveStorage, newStashKey, readStash } from "./leaveStash";
import { mergeMeta, type WorkspaceMeta } from "./workspaceMeta";

const PREFIX = "opennote.unsavedMeta.v1.";

/** 从 `base` 改到了 `mine`。 */
export interface UnsavedMeta {
  key: string;
  savedAt: number;
  base: WorkspaceMeta;
  mine: WorkspaceMeta;
}

/** 暂存从 `base` 到 `mine` 的改动，返回存下的；没有改动就不存。 */
export function stashUnsavedMeta(workspaceId: string, base: WorkspaceMeta, mine: WorkspaceMeta): UnsavedMeta[] {
  const store = leaveStorage();
  if (!store || JSON.stringify(mergeMeta(base, mine, base)) === JSON.stringify(mergeMeta(base, base, base))) return [];
  const unsaved = { key: newStashKey(PREFIX, workspaceId), savedAt: Date.now(), base, mine };
  store.setItem(unsaved.key, JSON.stringify(unsaved));
  return [unsaved];
}

/** 这个笔记本暂存着的改动，先存的在前。 */
export function readUnsavedMeta(workspaceId: string): UnsavedMeta[] {
  return readStash<UnsavedMeta>(PREFIX, workspaceId);
}

export function applyUnsavedMeta(disk: WorkspaceMeta, unsaved: readonly UnsavedMeta[]): WorkspaceMeta {
  return unsaved.reduce((meta, { base, mine }) => mergeMeta(base, mine, meta), disk);
}

/** 已经写进状态文件的，删掉。 */
export function dropUnsavedMeta(unsaved: readonly UnsavedMeta[]): void {
  for (const { key } of unsaved) dropStash(key);
}
