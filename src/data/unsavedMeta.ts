/**
 * 离开页面时还没写进 `.opennote/state.json` 的改动（星标、展开的文件夹、画布视口……）。
 *
 * 写文件是异步的，页面一刷新或关掉就中断；`localStorage` 是同步的，来得及。所以离开时把没落盘的
 * 几处暂存在这里，之后谁先打开或落盘这个笔记本，谁就把它叠到磁盘那一版上，写好了再删。
 *
 * 一次离开存一条、键各不相同：几个标签页一起关也不会互相盖掉。
 */

import { uid } from "../lib/utils";
import { mergeMeta, type WorkspaceMeta } from "./workspaceMeta";

const PREFIX = "opennote.unsavedMeta.v1.";

/** 从 `base` 改到了 `mine`。 */
export interface UnsavedMeta {
  key: string;
  savedAt: number;
  base: WorkspaceMeta;
  mine: WorkspaceMeta;
}

/** 站点存储可能被禁用（连读属性都抛）：那就没有暂存，界面另有提示（`ui.ts` 的 `storageBlockedReason`）。 */
function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** 暂存从 `base` 到 `mine` 的改动，返回存下的；没有改动就不存。 */
export function stashUnsavedMeta(workspaceId: string, base: WorkspaceMeta, mine: WorkspaceMeta): UnsavedMeta[] {
  const store = storage();
  if (!store || JSON.stringify(mergeMeta(base, mine, base)) === JSON.stringify(mergeMeta(base, base, base))) return [];
  const unsaved = { key: `${PREFIX}${workspaceId}.${uid()}`, savedAt: Date.now(), base, mine };
  store.setItem(unsaved.key, JSON.stringify(unsaved));
  return [unsaved];
}

/** 这个笔记本暂存着的改动，先存的在前。 */
export function readUnsavedMeta(workspaceId: string): UnsavedMeta[] {
  const store = storage();
  if (!store) return [];
  const found: UnsavedMeta[] = [];
  for (let index = 0; index < store.length; index += 1) {
    const key = store.key(index);
    if (!key?.startsWith(`${PREFIX}${workspaceId}.`)) continue;
    found.push(JSON.parse(store.getItem(key)!) as UnsavedMeta);
  }
  return found.sort((a, b) => a.savedAt - b.savedAt);
}

export function applyUnsavedMeta(disk: WorkspaceMeta, unsaved: readonly UnsavedMeta[]): WorkspaceMeta {
  return unsaved.reduce((meta, { base, mine }) => mergeMeta(base, mine, meta), disk);
}

/** 已经写进状态文件的，删掉。 */
export function dropUnsavedMeta(unsaved: readonly UnsavedMeta[]): void {
  for (const { key } of unsaved) storage()?.removeItem(key);
}
