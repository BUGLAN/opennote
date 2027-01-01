/**
 * Workspace-relative, POSIX-style paths. Every backend speaks this dialect:
 * `''` is the workspace root, `日记/2025-05.md` a nested note, `assets/a.png`
 * an image. Absolute paths and `..` never leave this module unresolved.
 *
 * ▍实现不在这里（2026-10-13 单仓改造）
 *
 * 路径的纯函数（归一化、`assertSafeRelative`、`isHiddenPath`、`joinPath` / `parentPath` /
 * `baseName` / `extName` / `stripExtension`、`sanitizeName` / `uniquePath`、`sameBytes`）
 * 已搬到 **`shared/paths.ts`**，客户端与服务端 **import 同一个文件**。
 * 这里只做 re-export，于是既有 import 路径（`../fs/paths`）一行不用改，
 * 而实现只有一份 —— 不是「两端各照规格实现一遍」。
 *
 * 留在本文件的只有**客户端自己的**东西：`.opennote/` 下的具体文件名常量与展示用的
 * 时间格式化。扩展名判据（含画布 `isCanvasPath`）全部住在 `shared/paths.ts` ——
 * 画布并入 `isMaterializable()` 之后它成了导入与拉取也要认的判据，与
 * `isMarkdownPath` / `isImagePath` 同源。
 */

export {
  META_DIR,
  assertSafeRelative,
  base64urlDecode,
  base64urlEncode,
  baseName,
  extName,
  findCaseFoldCollisions,
  foldCaseKey,
  idForPath,
  isAppleDouble,
  isCanvasPath,
  isHiddenPath,
  isHtmlPath,
  isImagePath,
  isMarkdownPath,
  isMaterializable,
  isValidPathDocId,
  joinPath,
  normalizeNfc,
  normalizePath,
  parentPath,
  pathFromLegacyId,
  pathSegments,
  sameBytes,
  sanitizeName,
  stripExtension,
  uniquePath,
  utf8Decode,
  utf8Encode,
} from "../../shared/paths";
export type { CaseFoldCollision } from "../../shared/paths";

import { isAppleDouble, isCanvasPath, isHiddenPath, isHtmlPath, isMarkdownPath, pathSegments } from "../../shared/paths";

/** Metadata directory that travels with a workspace. */
export const ASSETS_DIR = "assets";
export const STATE_FILE = ".opennote/state.json";
export const HISTORY_DIR = ".opennote/history";
export const TRASH_DIR = ".opennote/trash";
export const INBOX_DIR = ".opennote/inbox";

/**
 * 扫描时读入内存的 HTML 页面上限：与入库路径的单页上限（receive 的 `MAX_HTML_PAGE_BYTES`）同值。
 * 更大的只可能是外部塞进来的（coverage 报告之类）：读进来会常驻几十 MB、搜索还要对它跑正则，
 * 宁可不把它当一篇笔记（文件本身仍在磁盘与同步基线里，不受影响）。
 */
export const MAX_HTML_SCAN_BYTES = 24 * 1024 * 1024;

/**
 * 「这个文件是笔记本里的一篇」：Markdown 笔记、画布、HTML 页面。扫描、外部变更、
 * 树里的「文件 vs 目录」分派共用这一条，不在各处各写一遍 `isMarkdownPath || …`。
 */
export function isNoteFilePath(path: string): boolean {
  return !isAppleDouble(path) && (isMarkdownPath(path) || isCanvasPath(path) || isHtmlPath(path));
}

/**
 * 这个目录整棵不进笔记树。
 *
 * 附件目录不是「文件夹」：公共 `assets/` 与**按笔记名派生**的 `<笔记名>.assets/`
 * 都只是图片的家，出现在左栏里会把用户的目录树弄脏（`foo.assets` 不是他建的目录）。
 * **这条规则的镜像在 `electron/main.cjs` 的 `listWorkspaceFoldersForClip()`**
 * （剪藏页的落点候选也必须是「真的文件夹」）—— 改一处就要改两处。
 */
export function isOutsideNoteTree(dirPath: string): boolean {
  const name = pathSegments(dirPath).at(-1) ?? "";
  return isHiddenPath(dirPath) || name === ASSETS_DIR || name.endsWith(".assets") || name === "node_modules" || name === "dist" || name === "release";
}

/** 应用会把这个文件显示成一篇笔记（与 `scanWorkspace` 同一套判据）。 */
export function isShownAsNote(path: string, size: number): boolean {
  if (!isNoteFilePath(path) || (isHtmlPath(path) && size > MAX_HTML_SCAN_BYTES)) return false;
  const dirs = pathSegments(path).slice(0, -1);
  return !dirs.some((_, index) => isOutsideNoteTree(dirs.slice(0, index + 1).join("/")));
}

/** 人类可读的时间戳（列表里展示「最后修改」用）。 */
export function formatStamp(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
