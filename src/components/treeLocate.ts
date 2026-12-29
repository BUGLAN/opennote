import type { Id } from "../data/types";
import { noteRowKey, type TreeRow } from "./fileTreeRows";

/*
 * 文件树自动定位当前笔记：什么时候展开、什么时候滚。
 *
 * 只认「当前笔记换了」这一件事。打字、保存、同步、改名都不算，
 * 所以用户手动收起的文件夹不会自己又打开。树没显示时先欠着，显示出来再还。
 */

export type LocateStep = { kind: "expand"; id: Id } | { kind: "scroll"; index: number };

export interface TreeLocator {
  /** 每次渲染后报一遍现状。 */
  track(notebook: Id | null, noteId: Id | null): void;
  /** 从树里的行打开的：用户正看着它，不用定位。 */
  seen(noteId: Id): void;
  /** 路径改了（改名、移动）：还是同一篇。 */
  remap(replace: (id: Id) => Id): void;
  /** 树正显示着：下一步做什么。展开之后行数组会变，等下一次渲染再来问。 */
  next(rows: readonly TreeRow[], exists: (id: Id) => boolean): LocateStep | null;
}

export function createTreeLocator(): TreeLocator {
  let notebook: Id | null = null;
  let noteId: Id | null = null;
  /** `expand` = 必要时先展开祖先再滚；`scroll` = 只滚，行不在就算了。 */
  let pending: "expand" | "scroll" | null = null;

  return {
    track(nextNotebook, nextNote) {
      if (nextNotebook !== notebook) {
        // 打开笔记本时恢复出来的那篇不是用户刚打开的：上次收着的文件夹照旧收着。
        pending = nextNote !== null ? "scroll" : null;
      } else if (nextNote !== noteId) {
        pending = nextNote !== null ? "expand" : null;
      }
      notebook = nextNotebook;
      noteId = nextNote;
      if (notebook === null) pending = null;
    },
    seen(id) {
      noteId = id;
      pending = null;
    },
    remap(replace) {
      if (noteId !== null) noteId = replace(noteId);
    },
    next(rows, exists) {
      if (pending === null || noteId === null || !exists(noteId)) return null;
      const key = noteRowKey(noteId);
      const index = rows.findIndex((row) => row.key === key);
      if (index < 0 && pending === "expand") {
        pending = "scroll";
        return { kind: "expand", id: noteId };
      }
      pending = null;
      return index < 0 ? null : { kind: "scroll", index };
    },
  };
}
