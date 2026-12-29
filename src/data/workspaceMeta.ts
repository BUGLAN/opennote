/**
 * `.opennote/state.json` 的内容，以及几个标签页各改各的时怎么合。
 *
 * 每个标签页在内存里各有一份。落盘时不拿自己那份整个盖上去：只把「上次对齐之后自己改过的几处」
 * 叠到磁盘现在那一版上，别的标签页改的留着。
 */

import type { Id, SidebarTab } from "./types";

export interface WorkspaceMeta {
  version: number;
  starred: Id[];
  expanded: Id[];
  lastOpened: Id | null;
  /** UI bits that belong to this notebook rather than to this machine (D27). */
  ui?: { sidebarTab: SidebarTab };
  /*
   * 曾经还有 `titleOverrides` / `titlePinnedAt`（手动改过的显示名及其时间戳）。
   * 现在**文件名就是标题**（见 `library.ts` 的 `titleOf`），显示名没有第二个真源可存；旧 `state.json`
   * 里的这两个键读的时候直接丢掉，下一次写盘自然消失。
   */
  /**
   * 每张画布的视口（平移 + 缩放），按画布路径存：键跟着文件走
   * （改名/移动/进回收站/恢复），文件真删了才清账。
   */
  canvasViewport?: Record<Id, CanvasViewport>;
}

/** 画布视口：视图层（B 端）读它恢复「上次看到的位置」，写它持久化。 */
export interface CanvasViewport {
  x: number;
  y: number;
  zoom: number;
}

function mergeIds(base: readonly Id[], mine: readonly Id[], disk: readonly Id[]): Id[] {
  const removed = new Set(base.filter((id) => !mine.includes(id)));
  const added = mine.filter((id) => !base.includes(id));
  return [...new Set([...disk.filter((id) => !removed.has(id)), ...added])];
}

function sameViewport(a: CanvasViewport | undefined, b: CanvasViewport | undefined): boolean {
  return a?.x === b?.x && a?.y === b?.y && a?.zoom === b?.zoom;
}

function mergeViewports(
  base: Record<Id, CanvasViewport> = {},
  mine: Record<Id, CanvasViewport> = {},
  disk: Record<Id, CanvasViewport> = {},
): Record<Id, CanvasViewport> | undefined {
  const next = { ...disk };
  for (const id of new Set([...Object.keys(base), ...Object.keys(mine)])) {
    if (sameViewport(base[id], mine[id])) continue;
    if (mine[id]) next[id] = mine[id];
    else delete next[id];
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

/** 把从 `base` 到 `mine` 改过的几处叠到 `disk` 上；两边改了同一处时以 `mine` 为准。 */
export function mergeMeta(base: WorkspaceMeta, mine: WorkspaceMeta, disk: WorkspaceMeta): WorkspaceMeta {
  const ui = mine.ui?.sidebarTab === base.ui?.sidebarTab ? disk.ui : mine.ui;
  const canvasViewport = mergeViewports(base.canvasViewport, mine.canvasViewport, disk.canvasViewport);
  return {
    version: disk.version,
    starred: mergeIds(base.starred, mine.starred, disk.starred),
    expanded: mergeIds(base.expanded, mine.expanded, disk.expanded),
    lastOpened: mine.lastOpened === base.lastOpened ? disk.lastOpened : mine.lastOpened,
    ...(ui ? { ui } : {}),
    ...(canvasViewport ? { canvasViewport } : {}),
  };
}
