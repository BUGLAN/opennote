/**
 * 把 `FileSystemBackend`（真实文件系统的统一接口）适配成同步引擎要的
 * `SyncFileBackend`。
 *
 * ## 为什么是两层而不是一层
 *
 * `FileSystemBackend`（`src/fs/types.ts`）服务的是**整个应用**：读写笔记、列目录、
 * 改名、看元数据。它不知道同步，也不该知道。
 *
 * `SyncFileBackend`（`workspaceFiles.ts`）服务的是**同步**：只需要
 * 「列出全部条目 / 读 / 写 / 删」四件事，而且刻意做成「列出全部」而不是「递归遍历」——
 * 因为过滤与哈希才是同步相关的逻辑，遍历是各后端自己的事。
 *
 * 夹在中间的这一层只做**递归遍历**，并且是**唯一**一处递归：
 * 三个后端（node / fsa / opfs）的 `list()` 都只列**一层**，所以谁来走这棵树
 * 必须只有一份实现 —— 否则三个后端的同步行为会不一致，而那种不一致极难发现。
 *
 * ## 一个容易踩的坑：递归要有**深度上限**
 *
 * 同步会遍历用户的工作区。如果那里有一个符号链接指回上层目录（或 OPFS 里
 * 某种自引用结构），一个没有上限的递归会**把内存吃光**。
 * 所以这里限制深度，并在超限时**明确报错**而不是静默截断 ——
 * 静默截断意味着「一部分文件永远不同步」，而用户看不出为什么。
 */

import { normalizeNfc } from "../../shared/paths";
import { moveNoteToTrash, placeDiscardedInTrash } from "../data/trash";
import { caseMoveTempPath, moveCaseOnly } from "../fs/caseMove";
import { saveDiscardedVersion } from "../fs/history";
import { HISTORY_DIR, TRASH_DIR } from "../fs/paths";
import type { FileSystemBackend } from "../fs/types";
import { silenceWrites } from "../fs/writeLog";
import { withPathExclusive } from "../fs/writeObserver";
import type { LocalEntry, SyncFileAccess, SyncFileBackend } from "./workspaceFiles";

/** 目录递归的深度上限（防符号链接环 / 异常深的工作区）。 */
export const MAX_SYNC_DEPTH = 32;

/** 一次同步最多看多少个条目（与扫描的 `maxFiles` 同族的护栏）。 */
export const MAX_SYNC_ENTRIES = 20000;

export interface BackendSyncFilesOptions {
  backend: FileSystemBackend;
  maxDepth?: number;
  maxEntries?: number;
  /**
   * 这个目录（工作区相对路径）是否整棵不进同步 —— 给了就**不往里走**。
   *
   * 不剪枝的话，`.git/objects`、`node_modules`、`.opennote/history` 这些反正会被忽略的目录
   * 每轮都要整棵遍历一遍：慢不说，条目数还会撞上 `MAX_SYNC_ENTRIES` ——
   * 历史快照只增不减，撞上之后**每一轮同步都直接抛错**，改什么都推不上去。
   * 它们里面读不到的子目录也会被误报成「扫描不完整」，把正常的删除推断挂起。
   *
   * 判定必须与引擎的忽略规则同源（调用方传 `ignore.ts` 的判定），否则剪掉的就不只是被忽略的。
   */
  skipDir?: (path: string) => boolean;
}

/** 把工作区相对路径拼起来（永远用 `/`，与 did 的规范化一致）。 */
function joinPath(parent: string, name: string): string {
  return parent === "" ? name : `${parent}/${name}`;
}

/**
 * 递归列出**全部**条目（含被忽略的 —— 过滤是 `workspaceFiles.ts` 的事）。
 *
 * 顺序：深度优先，同一层内**按名字排序**。排序不是装饰：
 * 它让「同一棵树两次列出得到同样的顺序」，于是用例与诊断输出可比对。
 */
export interface ScanResult {
  entries: LocalEntry[];
  /** 读不到的目录（权限 / 被占用 / 竞态删掉）。**不是空目录** —— 上报给引擎，让它别推断删除。 */
  unreadable: { path: string; message: string }[];
}

async function listAll(options: BackendSyncFilesOptions): Promise<ScanResult> {
  const maxDepth = options.maxDepth ?? MAX_SYNC_DEPTH;
  const maxEntries = options.maxEntries ?? MAX_SYNC_ENTRIES;
  const out: LocalEntry[] = [];
  /*
   * ★ 读不到的目录**必须上报**，不能 `continue` 了事（H3）。
   *
   * 一个被占用/无权限的子目录如果静默消失，它下面的每一条都会从扫描结果里消失 ⇒
   * `planPush` 把「没看见」判成「用户删了」⇒ 远端批量墓碑 ⇒ 其它设备跟着删。
   * 这里只做到「如实收集」，要不要因此挂起删除由引擎决定（它才有账本与预算的视野）。
   */
  const unreadable: { path: string; message: string }[] = [];
  /** 显式的栈，避免深目录把调用栈压爆。 */
  const queue: { path: string; depth: number }[] = [{ path: "", depth: 0 }];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth > maxDepth) {
      // 明确报错，不静默截断 —— 静默截断意味着「一部分文件永远不同步」。
      throw new Error(`工作区目录太深（超过 ${maxDepth} 层）：${current.path || "."}`);
    }
    let entries;
    try {
      entries = await options.backend.list(current.path);
    } catch (error) {
      // 读不了的目录（权限 / 被占用 / 竞态删掉）：跳过这一支，但**如实记下来**。
      unreadable.push({ path: current.path, message: error instanceof Error ? error.message : String(error) });
      continue;
    }
    for (const entry of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const path = joinPath(current.path, entry.name);
      const isDir = entry.kind === "directory";
      // 整棵被忽略的目录：不列、不计数、不往下走（见 `skipDir`）。
      if (isDir && options.skipDir?.(path) === true) continue;
      /*
       * ★ size / mtime 必须带下去：哈希缓存（`hashCache.ts`）靠它们判「这个文件没变」，
       * 少了它们就只能每个文件读一遍重算哈希 —— 「改一个字扫全库」的根因之一。
       * 目录上的这两个值不可靠（见 `FileSystemBackend.stat`），所以只给文件带。
       */
      out.push(isDir ? { path, isDir } : { path, isDir, size: entry.size, mtimeMs: entry.mtimeMs });
      if (out.length > maxEntries) {
        throw new Error(`工作区条目太多（超过 ${maxEntries} 个），请检查是否误选了很大的目录`);
      }
      if (isDir) queue.push({ path, depth: current.depth + 1 });
    }
  }
  return { entries: out, unreadable };
}

/**
 * 只改大小写的移动；三个路径（旧、临时、新）都静默，理由同下面的写方法。
 *
 * 两步之间占住路径：应用自己的保存插进来的话，旧名会重新出现，第二步就落不回去了。
 */
async function moveCaseSilently(backend: FileSystemBackend, from: string, to: string): Promise<void> {
  const temp = caseMoveTempPath(from);
  await withPathExclusive(backend, [from, temp, to], (files) =>
    silenceWrites([from, temp, to], () => moveCaseOnly(files, from, to, temp)),
  );
}

/** 目录里的真名（不存在的目录 = 空）。 */
async function namesIn(backend: FileSystemBackend, dir: string): Promise<Set<string>> {
  if (dir !== "" && !(await backend.exists(dir))) return new Set();
  return new Set((await backend.list(dir)).map((entry) => normalizeNfc(entry.name)));
}

/**
 * 把 `from` 改成只差大小写的 `to`，逐级让磁盘上的真名变过去。
 *
 * 目录这一级分两种磁盘：
 * - **不敏感**（macOS / Windows）：`dir` 与 `Dir` 是同一个目录，只能整个改名 ——
 *   只搬文件的话它会落回旧写法的目录里，扫描出来还是旧名；
 * - **敏感**（Linux / 浏览器本地）：那是两个目录，只搬这一个文件。
 */
async function renameCase(backend: FileSystemBackend, from: string, to: string): Promise<void> {
  const source = from.split("/");
  const target = to.split("/");
  let parent = "";
  for (let index = 0; index < target.length; index += 1) {
    const oldName = source[index]!;
    const newName = target[index]!;
    const wanted = joinPath(parent, newName);
    if (oldName !== newName) {
      const names = await namesIn(backend, parent);
      const isFile = index === target.length - 1;
      if (names.has(oldName)) {
        const sameEntry = !names.has(newName) && (await backend.exists(wanted));
        if (!isFile && !sameEntry) {
          await moveCaseSilently(backend, joinPath(parent, source.slice(index).join("/")), to);
          return;
        }
        if (names.has(newName)) throw new Error(`目标路径已存在：${wanted}`);
        await moveCaseSilently(backend, joinPath(parent, oldName), wanted);
      } else if (!names.has(newName)) {
        throw new Error(`找不到：${from}`);
      }
      // 只剩新名：这一级已经改好了（同一个目录里的上一篇顺带改的）。
    }
    parent = wanted;
  }
}

/** 见 `SyncFileBackend.alignFolderCase`。只在大小写不敏感的磁盘上才会真的动。 */
async function alignFolderCase(backend: FileSystemBackend, dir: string): Promise<void> {
  if (!(await backend.exists(dir))) return;
  const slash = dir.lastIndexOf("/");
  const parent = slash < 0 ? "" : dir.slice(0, slash);
  const name = dir.slice(slash + 1);
  const names = await namesIn(backend, parent);
  if (names.has(name)) return;
  const actual = [...names].find((item) => item.toLowerCase() === name.toLowerCase());
  if (actual !== undefined) await moveCaseSilently(backend, joinPath(parent, actual), dir);
}

/**
 * 造一个给同步用的后端。
 *
 * `remove()` 用 `recursive: true`：远端确认删除一条路径时，本地那一侧可能
 * 已经变成了目录（或反过来），不递归删会留下半棵树 —— 而半棵树会被下一轮
 * 同步当成「新增」，于是**刚删掉的东西又回来了**。
 *
 * ## ★ 每个写方法都要静默（否则同步会自己触发自己）
 *
 * 后端现在是「写完就报告」的（`src/fs/writeObserver.ts`）：所有产地共用一个对象，
 * 于是**同步自己的拉取落地也会报告**。不静默的话：拉一轮 → 触发一轮 → 又拉一轮。
 *
 * 静默点选在**这里**而不是 `attach.ts`，理由是它才是「同步往本地写」的唯一出口
 * （`write` / `remove` / `trash`），而 `attach` 只负责把它们接上。
 * 静默是**按路径**的（见 `writeLog.ts` 纪律②）：一次全量拉取写几百篇要十几秒，
 * 期间用户正在打字的那个保存必须照常触发推送。
 */
export function createBackendSyncFiles(options: BackendSyncFilesOptions): SyncFileBackend {
  const access = (backend: FileSystemBackend): SyncFileAccess => ({
    read: (path) => backend.readBytes(path),
    write: (path, bytes) => silenceWrites([path], () => backend.writeBytes(path, bytes)),
    stat: (path) => backend.stat(path),
    remove: (path) => silenceWrites([path], () => backend.remove(path, { recursive: true })),
    trash: (path, bytes) => silenceWrites([path, TRASH_DIR, HISTORY_DIR], () => moveNoteToTrash(backend, path, bytes)),
  });
  return {
    list: async () => (await listAll(options)).entries,
    /*
     * ★ 带「扫描是否完整」的那一版（H3）。引擎优先用它；
     * 没有它的后端（测试替身 / 老适配器）退回 `list()`，语义是「这一轮我扫全了」。
     */
    listWithIssues: () => listAll(options),
    ...access(options.backend),
    // 与应用自己的保存排同一个队（`observeWrites`），核对和写入之间插不进用户的保存。
    exclusive: (path, run) => withPathExclusive(options.backend, [path], (files) => run(access(files))),
    saveDiscarded: (path, bytes) => saveDiscardedVersion(options.backend, path, bytes),
    trashDiscarded: (path, bytes, previous) =>
      withPathExclusive(options.backend, [path, `${TRASH_DIR}/${path}`], (files) =>
        silenceWrites([TRASH_DIR, HISTORY_DIR], () => placeDiscardedInTrash(files, path, bytes, previous)),
      ),
    renameCase: (from, to) => renameCase(options.backend, from, to),
    alignFolderCase: (dir) => alignFolderCase(options.backend, dir),
  };
}
