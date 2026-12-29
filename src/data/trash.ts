/**
 * **同步层**把一篇笔记放进回收站（`.opennote/trash/<原路径>`，重名加序号）。
 *
 * 用户自己删走 `library.trashNote`；同步删的时候拿不到库层，却要放进同一个地方、按同一套规则，
 * 侧栏的回收站和「恢复」才认得。两边共用的零件（历史搬家、附件引用改写）各有唯一产地，这里只是排顺序。
 *
 * 调用方必须已经占住这条路径（`withPathExclusive`），并传进来占住之后的那个 `files`。
 */

import { moveHistory } from "../fs/history";
import { TRASH_DIR, baseName, isMarkdownPath, joinPath, parentPath, uniquePath } from "../fs/paths";
import type { FileSystemBackend } from "../fs/types";
import { rebaseSharedAssetRefs } from "./assetPaths";

/** 放到 `trashPath` 之后，指向共享附件目录的引用该怎么写；不用改就返回 `null`。 */
function rebased(bytes: Uint8Array, trashPath: string): Uint8Array | null {
  if (!isMarkdownPath(trashPath)) return null;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null; // 不是合法的 UTF-8：一个字节都不改
  }
  const next = rebaseSharedAssetRefs(text, trashPath);
  return next === text ? null : new TextEncoder().encode(next);
}

/** 逐个试这么多个序号还没空位，就改成列目录。 */
const PROBE_LIMIT = 20;

/**
 * 回收站里还没被占的名字：重名就加序号。
 *
 * 平时逐个问「有没有」，不列目录：一次删很多篇时，每篇都列一遍越来越长的回收站会很慢。
 * `foldCase` 才列，并把大小写折叠后比 —— 有的后端（浏览器本地）不许只差大小写的两个名字放在一起。
 */
async function freeTrashPath(files: FileSystemBackend, requested: string, foldCase = false): Promise<string> {
  const taken = new Set<string>();
  let candidate = requested;
  while (!foldCase && taken.size < PROBE_LIMIT) {
    if (!(await files.exists(candidate))) return candidate;
    taken.add(candidate);
    candidate = uniquePath(requested, taken);
  }
  const dir = parentPath(requested);
  for (const entry of (await files.exists(dir)) ? await files.list(dir) : []) taken.add(joinPath(dir, entry.name));
  return uniquePath(requested, taken, { foldCase: true });
}

/**
 * 把 `path` 移进回收站，历史跟着走。返回它在回收站里的路径。
 *
 * 移不动就抛，原文件还在原处。`bytes` = 它现在的内容（调用方刚核对过，不再读一遍）。
 */
export async function moveNoteToTrash(files: FileSystemBackend, path: string, bytes: Uint8Array): Promise<string> {
  const requested = joinPath(TRASH_DIR, path);
  let trashPath = await freeTrashPath(files, requested);
  try {
    await files.move(path, trashPath);
  } catch (error) {
    // 是不是被只差大小写的名字挡住了；不是就报原来的错。
    const other = await freeTrashPath(files, requested, true).catch(() => trashPath);
    if (other === trashPath || (await files.exists(trashPath))) throw error;
    trashPath = other;
    await files.move(path, trashPath);
  }
  await moveHistory(files, path, trashPath);
  const next = rebased(bytes, trashPath);
  if (next !== null) {
    // 笔记已经在回收站里了：引用没改成只影响在回收站里看图，恢复时会按最终位置重算。
    await files.writeBytes(trashPath, next).catch((error: unknown) => {
      console.warn("[opennote] 移进回收站后没能更新附件引用", baseName(trashPath), error);
    });
  }
  return trashPath;
}

export interface TrashedDiscard {
  trashPath: string;
  /** 这一篇是这次放进去的；`false` = 回收站里本来就有。 */
  created: boolean;
}

/**
 * 本机已经没有 `path`，把冲突里放弃的那一版（`bytes`）作为一篇放进回收站，让它的历史有入口。
 *
 * 回收站里已经有这一篇（用户在应用里删的）就不重复放，只把历史并过去。
 * `previous` = 同一次裁决里刚放进去的那篇：远端又变了，换成新的这一版。
 */
export async function placeDiscardedInTrash(
  files: FileSystemBackend,
  path: string,
  bytes: Uint8Array,
  previous: TrashedDiscard | null,
): Promise<TrashedDiscard> {
  const trashPath = previous?.trashPath ?? joinPath(TRASH_DIR, path);
  const created = previous?.created ?? !(await files.exists(trashPath));
  if (created) await files.writeBytes(trashPath, rebased(bytes, trashPath) ?? bytes);
  await moveHistory(files, path, trashPath);
  return { trashPath, created };
}
