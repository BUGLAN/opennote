/**
 * 同一个浏览器里开着同一个笔记本的其他标签页。
 *
 * 它们读写的是同一份文件，却各有各的内存：谁往磁盘写了什么就广播出去，其他标签页按路径刷新界面。
 * 跟着「打开笔记本」走，与开没开同步无关；同步自己写下的文件不发写入通知（`writeLog.ts` 的静默），
 * 由 `appSync` 用同一种消息补报。
 *
 * 只有浏览器里的笔记本（opfs / fsa）需要：桌面版一个笔记本一个窗口，手机版只有一个 WebView。
 */

import { META_DIR, STATE_FILE, TRASH_DIR, normalizePath } from "../fs";
import type { ExclusiveRunner } from "../fs/writeObserver";
import { onWorkspaceWrite } from "../fs/writeLog";
import { onTabMessage, postToTabs, syncLockKey, withFileLocks } from "../sync/tabLock";
import type { WorkspaceRecord } from "./workspaces";

/** 一批变了的路径。 */
export interface TabChanges {
  paths: string[];
  /** 其中只是新建出来的目录：里面还没有东西。 */
  created: ReadonlySet<string>;
}

export interface TabPeers {
  /**
   * 开始通知别人，并处理收到的（`start` 之前收到的先攒着：打开笔记本时磁盘正扫到一半）。
   * `refresh` 返回其中还有没落盘内容的：它们可能还没处理完，`wrote` 要继续认得。
   */
  start(refresh: (changes: TabChanges) => Promise<string[]>): void;
  /** 磁盘上这一版是不是另一个标签页写的（而不是别的程序）。 */
  wrote(path: string): boolean;
  /** 标签页之间对同一个文件「核对再写」的互斥，交给 `observeWrites`。 */
  exclusive: ExclusiveRunner;
  close(): void;
}

/** 账本、历史、收件箱暂存与界面无关；回收站和笔记本状态（星标等）例外。 */
function isShown(path: string): boolean {
  if (path === STATE_FILE) return true;
  if (path === TRASH_DIR || path.startsWith(`${TRASH_DIR}/`)) return true;
  return path !== META_DIR && !path.startsWith(`${META_DIR}/`);
}

export function joinTabPeers(record: Pick<WorkspaceRecord, "kind" | "location">): TabPeers | null {
  if (record.kind !== "opfs" && record.kind !== "fsa") return null;
  const key = syncLockKey(record);
  /** 收到了、还没刷新的路径 → 是不是只建了目录。 */
  let waiting = new Map<string, boolean>();
  /** 收到了、还没处理完的路径。 */
  const theirs = new Set<string>();
  let refreshing = false;
  let refresh: ((changes: TabChanges) => Promise<string[]>) | null = null;
  let closed = false;

  /** 一次只刷一批，期间到的合成下一批：另一个标签页导入几百篇时不必一篇一篇刷。 */
  const drain = async (): Promise<void> => {
    if (refreshing || refresh === null) return;
    refreshing = true;
    while (waiting.size > 0 && !closed) {
      const batch = waiting;
      waiting = new Map();
      const created = new Set([...batch].filter(([, onlyCreated]) => onlyCreated).map(([path]) => path));
      try {
        const unsaved = new Set(await refresh({ paths: [...batch.keys()], created }));
        for (const path of batch.keys()) if (!unsaved.has(path) && !waiting.has(path)) theirs.delete(path);
      } catch (error) {
        console.warn("[opennote] 其他标签页写了文件，刷新界面失败", error);
      }
    }
    refreshing = false;
  };

  const offs = [
    onTabMessage(key, (message) => {
      if (message.type !== "files") return;
      for (const path of message.paths) {
        waiting.set(path, message.created === true && waiting.get(path) !== false);
        theirs.add(path);
      }
      void drain();
    }),
  ];
  return {
    start(next) {
      refresh = next;
      offs.push(
        onWorkspaceWrite((write) => {
          const paths = write.paths.map(normalizePath).filter(isShown);
          if (paths.length > 0) postToTabs({ type: "files", key, paths, ...(write.content ? {} : { created: true }) });
        }),
      );
      void drain();
    },
    // 浏览器笔记本只有应用自己会写；本机文件夹还可能被别的程序改，只认收到过通知的。
    wrote: (path) => record.kind === "opfs" || theirs.has(path),
    exclusive: (paths, run) => withFileLocks(key, paths, run),
    close() {
      closed = true;
      for (const off of offs) off();
    },
  };
}
