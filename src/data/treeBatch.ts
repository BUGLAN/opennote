import {
  deleteFolder,
  folderPath,
  getLibrary,
  moveFolder,
  moveNote,
  onIdsRemapped,
  restoreFolder,
  restoreNote,
  setStarred,
  trashNote,
} from "./library";
import type { Id } from "./types";

/*
 * 对文件树里的一批笔记和文件夹做同一件事。
 *
 * 逐个做、不并行：底下每一步都要读写同一份笔记库。做不成的那几项由数据层各自报错，
 * 这里只数出来；「图片没跟上」这类告警收在一起，由界面说一次。
 */

export interface TreeItem {
  kind: "note" | "folder";
  id: Id;
}

export interface BatchResult {
  done: number;
  failed: number;
  /** 东西已经到位，但图片没跟上的原因。 */
  warnings: string[];
}

export interface UndoableBatch extends BatchResult {
  /** 把这一批做成了的一次撤回。 */
  undo: () => Promise<BatchResult>;
}

function parentOf(item: TreeItem): Id | null {
  const { notes, folders } = getLibrary();
  return (item.kind === "note" ? notes[item.id]?.folderId : folders[item.id]?.parentId) ?? null;
}

/** 文件夹和它里面的东西同时在内时，只留文件夹。 */
export function topLevelItems(items: readonly TreeItem[]): TreeItem[] {
  const { folders } = getLibrary();
  const chosen = new Set(items.filter((item) => item.kind === "folder").map((item) => item.id));
  return items.filter((item) => {
    const parent = parentOf(item);
    return parent === null || !folderPath(parent, folders).some((folder) => chosen.has(folder.id));
  });
}

/** 都在同一个文件夹里就返回它（根目录是 `null`），否则 `undefined`。 */
export function commonParent(items: readonly TreeItem[]): Id | null | undefined {
  const parents = new Set(items.map(parentOf));
  return parents.size === 1 ? [...parents][0] : undefined;
}

type Move = TreeItem & { to: Id | null };

async function runMoves(moves: readonly Move[]): Promise<BatchResult & { back: Move[] }> {
  // 移动会改路径，途中也可能有自动改名：两头都跟着 `onIdsRemapped` 走，后面几步不会拿着旧路径。
  const steps = moves.map((move) => ({ ...move, from: parentOf(move) }));
  const stop = onIdsRemapped((replace) => {
    for (const step of steps) {
      step.id = replace(step.id);
      if (step.from !== null) step.from = replace(step.from);
      if (step.to !== null) step.to = replace(step.to);
    }
  });
  const moved: typeof steps = [];
  const warnings: string[] = [];
  let failed = 0;
  try {
    for (const step of steps) {
      if (step.from === step.to) continue;
      const result =
        step.kind === "note"
          ? await moveNote(step.id, step.to)
          : { path: await moveFolder(step.id, step.to), assetsWarning: null };
      if (result.assetsWarning) warnings.push(result.assetsWarning);
      if (result.path === null) failed += 1;
      else moved.push(step);
    }
    return { done: moved.length, failed, warnings, back: moved.map(({ kind, id, from }) => ({ kind, id, to: from })) };
  } finally {
    stop();
  }
}

/** 一起移到 `to`；本来就在那儿的不算。 */
export async function moveItems(items: readonly TreeItem[], to: Id | null): Promise<UndoableBatch> {
  const { back, ...result } = await runMoves(topLevelItems(items).map((item) => ({ ...item, to })));
  return { ...result, undo: () => runMoves(back) };
}

export async function trashItems(items: readonly TreeItem[]): Promise<UndoableBatch> {
  const undo: (() => Promise<{ path: Id | null; assetsWarning: string | null }>)[] = [];
  const warnings: string[] = [];
  let failed = 0;
  for (const { kind, id } of topLevelItems(items)) {
    if (kind === "folder") {
      const starred = Object.values(getLibrary().notes).filter((note) => note.starred && note.id.startsWith(`${id}/`));
      const trashed = await deleteFolder(id, "trash");
      if (trashed === null) {
        failed += 1;
        continue;
      }
      undo.push(async () => {
        const path = await restoreFolder(trashed, id);
        // 文件夹进回收站时星标记录就清掉了，撤回要补上。
        if (path !== null) for (const note of starred) setStarred(`${path}${note.id.slice(id.length)}`, true);
        return { path, assetsWarning: null };
      });
    } else {
      const { path, assetsWarning } = await trashNote(id, { collectWarning: true });
      if (assetsWarning) warnings.push(assetsWarning);
      if (path === null) failed += 1;
      else undo.push(() => restoreNote(path, { to: id, collectWarning: true }));
    }
  }
  return {
    done: undo.length,
    failed,
    warnings,
    undo: async () => {
      const result: BatchResult = { done: 0, failed: 0, warnings: [] };
      for (const step of undo) {
        const { path, assetsWarning } = await step();
        if (assetsWarning) result.warnings.push(assetsWarning);
        if (path === null) result.failed += 1;
        else result.done += 1;
      }
      return result;
    },
  };
}
