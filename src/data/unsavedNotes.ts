/**
 * 离开页面时还没写进文件的正文（存放方式见 `leaveStash.ts`）。
 *
 * 连同「当时磁盘上是哪一版」一起存：下次打开时，磁盘上还是那一版才能接着写，
 * 已经被别处改过就不能盖（`library.ts` 的 `planUnsavedNotes`）。
 */

import type { Id } from "./types";
import { leaveStorage, newStashKey, readStash } from "./leaveStash";

const PREFIX = "opennote.unsavedNote.v1.";

export interface UnsavedNote {
  key: string;
  savedAt: number;
  path: Id;
  /** 编辑器里的正文。 */
  text: string;
  /** 当时磁盘上的那一版；`null` = 新建的，还没写过盘。 */
  saved: string | null;
  /** 离开时正写到一半的那一版：之后磁盘上可能是它，也可能还是 `saved`。 */
  writing: string | null;
}

/** 一版旧正文，只记和 `text` 不同的那一段：多半只差几个字，整份再存一遍会白占一半容量。 */
interface Diff {
  start: number;
  end: number;
  middle: string;
}

function diffFrom(text: string, old: string): Diff {
  const most = Math.min(text.length, old.length);
  let start = 0;
  while (start < most && text[start] === old[start]) start += 1;
  let end = 0;
  while (end < most - start && text[text.length - 1 - end] === old[old.length - 1 - end]) end += 1;
  return { start, end, middle: old.slice(start, old.length - end) };
}

function applyDiff(text: string, { start, end, middle }: Diff): string {
  return text.slice(0, start) + middle + text.slice(text.length - end);
}

type Stored = Omit<UnsavedNote, "saved" | "writing"> & { saved: Diff | null; writing: Diff | null };

/** 暂存一篇，返回它的键；给了 `key` 就换掉那一条。存不下（太长、配额满、站点存储被禁用）就抛。 */
export function stashUnsavedNote(workspaceId: string, note: Omit<UnsavedNote, "key" | "savedAt">, key?: string): string {
  const store = leaveStorage();
  if (!store) throw new Error("浏览器禁用了站点存储");
  const { path, text } = note;
  const stored: Stored = {
    key: key ?? newStashKey(PREFIX, workspaceId),
    savedAt: Date.now(),
    path,
    text,
    saved: note.saved === null ? null : diffFrom(text, note.saved),
    writing: note.writing === null ? null : diffFrom(text, note.writing),
  };
  try {
    store.setItem(stored.key, JSON.stringify(stored));
  } catch (error) {
    throw new Error("浏览器给这个网站的存储空间满了", { cause: error });
  }
  return stored.key;
}

/** 这个笔记本暂存着的正文，**后存的在前**。 */
export function readUnsavedNotes(workspaceId: string): UnsavedNote[] {
  return readStash<Stored>(PREFIX, workspaceId)
    .reverse()
    .map((stored) => ({
      ...stored,
      saved: stored.saved && applyDiff(stored.text, stored.saved),
      writing: stored.writing && applyDiff(stored.text, stored.writing),
    }));
}
