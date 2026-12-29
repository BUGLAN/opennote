import { folderChoiceList, folderPath, folderPathLabel, getLibrary, onIdsRemapped, setStarred, trashNote } from "../data/library";
import { commonParent, moveItems, topLevelItems, trashItems, type BatchResult, type TreeItem, type UndoableBatch } from "../data/treeBatch";
import type { Id, Note } from "../data/types";
import { askConfirm, askFolder } from "../lib/dialogs";
import { notify } from "../lib/toast";
import type { MenuItem } from "./Overlays";

/*
 * 文件树多选之后能做的事：移动到…、加 / 取消星标、移到回收站，以及整批拖放。
 * 每一批只说一次结果，撤销也是整批。单独一篇移到回收站也走这里，只是提示里写它的标题。
 */

async function undoBatch(undo: UndoableBatch["undo"], title?: string): Promise<void> {
  const { failed, warnings } = await undo();
  if (failed) notify(`${title ?? `${failed} 项`}没能撤销`, { kind: "danger", detail: warnings.join("；") || undefined });
  else if (warnings.length) notify("已撤销，但有图片没跟上", { kind: "danger", detail: warnings.join("；") });
}

/** `title` = 只有一篇时用它的标题称呼，不说「1 项」。 */
function report(result: UndoableBatch, what: string, title?: string): void {
  // 一项都没成：每一项的原因数据层已经报过了。
  if (!result.done) return;
  const { failed, warnings }: BatchResult = result;
  const problems = [failed ? `${failed} 项没成功` : "", warnings.length ? "有图片没跟上" : ""].filter(Boolean).join("，");
  notify(`${title ?? `${result.done} 项`}已${what}${problems && `，但${problems}`}`, {
    kind: problems ? "danger" : "info",
    detail: warnings.join("；") || undefined,
    action: { label: "撤销", run: () => void undoBatch(result.undo, title) },
  });
}

export async function moveBatch(items: readonly TreeItem[], target: Id | null): Promise<void> {
  const where = target === null ? "笔记本根目录" : folderPathLabel(target);
  report(await moveItems(items, target), `移动到「${where}」`);
}

async function pickBatchTarget(items: readonly TreeItem[]): Promise<void> {
  const from = commonParent(items);
  const folders = new Set(items.filter((item) => item.kind === "folder").map((item) => item.id));
  const choice = await askFolder({
    title: "移动到…",
    message: `把选中的 ${items.length} 项移到哪个文件夹？`,
    // 文件夹不能移进它自己里面。
    choices: folderChoiceList(from).filter(({ id }) => id === null || !folderPath(id).some((folder) => folders.has(folder.id))),
    value: from,
    confirmLabel: "移动",
  });
  if (choice) await moveBatch(items, choice.id);
}

async function trashBatch(items: readonly TreeItem[]): Promise<void> {
  if (items.some((item) => item.kind === "folder")) {
    const confirmed = await askConfirm({
      title: `把选中的 ${items.length} 项移到回收站？`,
      message: "文件夹连同里面的笔记一起移走。",
      confirmLabel: "移到回收站",
      danger: true,
    });
    if (!confirmed) return;
  }
  report(await trashItems(items), "移入回收站");
}

export async function trashOne({ id, title, trashed }: Note): Promise<void> {
  if (trashed) {
    notify(`「${title}」已经在回收站里`);
    return;
  }
  report(await trashItems([{ kind: "note", id }]), "移入回收站", `「${title}」`);
}

/** 新建之后的提示。文件可能马上被改名（磁盘上已有同名的、用户自己改了），「移到回收站」要跟着新路径走。 */
export function announceCreated(note: Note, message: string): void {
  let { id } = note;
  const stop = onIdsRemapped((replace) => (id = replace(id)));
  const duration = 6000;
  notify(message, { duration, action: { label: "移到回收站", run: () => void trashNote(id) } });
  setTimeout(stop, duration);
}

export function batchMenu(selected: readonly TreeItem[]): MenuItem[] {
  const items = topLevelItems(selected);
  const { notes } = getLibrary();
  // 星标只属于笔记，选中的文件夹不算；全都加过了才是「取消」。
  const starrable = selected.filter((item) => item.kind === "note");
  const starred = starrable.every((item) => notes[item.id]?.starred);
  return [
    { id: "move", label: "移动到…", icon: "move", run: () => void pickBatchTarget(items) },
    ...(starrable.length
      ? [
          {
            id: "star",
            label: starred ? "取消星标" : "加星标",
            icon: "star" as const,
            run: () => starrable.forEach((item) => setStarred(item.id, !starred)),
          },
        ]
      : []),
    { id: "trash", label: "移到回收站", icon: "trash", danger: true, separatorBefore: true, run: () => void trashBatch(items) },
  ];
}
