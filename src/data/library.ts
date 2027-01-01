import {
  ASSETS_DIR,
  HISTORY_DIR,
  MAX_HTML_SCAN_BYTES,
  META_DIR,
  STATE_FILE,
  TRASH_DIR,
  baseName,
  extName,
  findCaseFoldCollisions,
  isCanvasPath,
  isHtmlPath,
  isImagePath,
  isMarkdownPath,
  isNoteFilePath,
  isOutsideNoteTree,
  joinPath,
  normalizeNfc,
  normalizePath,
  parentPath,
  sameBytes,
  sanitizeName,
  stripExtension,
  uniquePath,
  type EntryInfo,
  type FileSystemBackend,
} from "../fs";
import { createStore, useStore } from "../lib/store";
import {
  derivePlaceholderTitle,
  deriveTags,
  isPlaceholderName,
  normalizeEol,
} from "../lib/utils";
// 附件目录的**唯一产地**（`<目录>/<笔记名>.assets/`）。这里只 import，绝不自己再写一遍
// 派生规则 —— 剪藏接收端（`src/lib/clip/receive.ts`）用的是同一个函数，两个产地会漂移。
// 同理，引用文本的写法（带空格时要写成 `<…>`）也只从 `markdownRef` 来。
import {
  assetFinalName,
  assetsDirFor,
  legacyAssetsDirFor,
  markdownRef,
  rebaseLegacyAssetRefs,
  rebaseSharedAssetRefs,
  relativeAssetRef,
  sharedAssetFilesIn,
} from "../lib/clip/landing";
import { notify } from "../lib/toast";
import { desktopBridge, type WorkspaceFileChange } from "../desktop/bridge";
// 画布（JSON Canvas）的纯逻辑：解析/序列化与引用改写都住在 src/canvas，
// 本文件只负责把它们接进「扫描 → 内存镜像 → 防抖落盘」的既有链路。
import { parseCanvas, serializeCanvas } from "../canvas/jsonCanvas";
import { canvasesReferencing as findCanvasRefs, rewriteFileRefs } from "../canvas/refs";
// 同步层登记的「未落盘内容撞上磁盘新版」处理函数。**方向永远是 data/ → sync/**，
// 不许反过来（`src/sync/*` 不静态 import 本文件），否则两边互相 import 成环。
import { unsavedEditKeeper, type KeepOutcome } from "../sync/mode";
import { beginWrite, fileStates, type FileRecord, type FileStamp } from "./fileStates";
import { listOptionalDirectory, readOptionalText } from "./optionalFiles";
import { searchTextOf, snippetTextOf, stopWarmingSearchText, warmSearchText } from "./searchText";
import {
  isReadOnlyKind,
  noteKind,
  type Folder,
  type FolderChoice,
  type Id,
  type Note,
  type NoteKind,
  type SidebarTab,
  type Snapshot,
  type SnapshotMeta,
  type SnapshotReason,
  type SortKey,
} from "./types";
import { joinTabPeers, type TabChanges, type TabPeers } from "./tabPeers";
import { mergeMeta, type CanvasViewport, type WorkspaceMeta } from "./workspaceMeta";
import { applyUnsavedMeta, dropUnsavedMeta, readUnsavedMeta, stashUnsavedMeta, type UnsavedMeta } from "./unsavedMeta";
import { dropStash } from "./leaveStash";
import { readUnsavedNotes, stashUnsavedNote, type UnsavedNote } from "./unsavedNotes";
import { getUi, patchUi } from "./ui";
import { activeWorkspaceRecord, resolveBackend, setActiveWorkspace, type WorkspaceRecord } from "./workspaces";
/*
 * 写入通知（方案 B）：所有写入产地共同的下游是 `FileSystemBackend` 本身，
 * 所以「有字节落盘」这件事在那一层统一报告，而不是在四个产地各加一行。
 * 见 `src/fs/writeLog.ts` 模块头（含本次缺陷的完整证据链）。
 */
import { moveCaseOnly } from "../fs/caseMove";
import { observeWrites, withPathExclusive } from "../fs/writeObserver";
import { moveHistory, pruneSnapshotFiles, snapshotFileName } from "../fs/history";
import { reportUnknownWorkspaceWrite, reportWorkspaceWrite } from "../fs/writeLog";

/* ============================================================================
   The vault: a folder on disk, mirrored in memory for instant search and
   rendering. Files are the single source of truth — every mutation is written
   back through the active filesystem backend.
   ========================================================================= */

export interface LibraryState {
  ready: boolean;
  loading: boolean;
  workspace: WorkspaceRecord | null;
  notes: Record<Id, Note>;
  folders: Record<Id, Folder>;
  trash: Record<Id, Note>;
  dirty: Record<Id, true>;
  error: string | null;
  lastSavedAt: number | null;
  stats: { files: number; bytes: number };
}

const emptyState: LibraryState = {
  ready: false,
  loading: false,
  workspace: null,
  notes: {},
  folders: {},
  trash: {},
  dirty: {},
  error: null,
  lastSavedAt: null,
  stats: { files: 0, bytes: 0 },
};

export const libraryStore = createStore<LibraryState>(emptyState);

export function useLibrary(): LibraryState {
  return useStore(libraryStore);
}

export function getLibrary(): LibraryState {
  return libraryStore.get();
}

const defaultMeta: WorkspaceMeta = { version: 1, starred: [], expanded: [], lastOpened: null };

/**
 * `state.json` 里的 `canvasViewport`：只留「非空路径 → x/y/zoom 三个有限数、
 * zoom 为正」，别的一律丢掉。坏条目静默
 * 丢弃而不是整张表作废 —— 一张坏视口不该让其它画布的位置也丢掉。
 */
function readCanvasViewports(value: unknown): Record<Id, CanvasViewport> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out: Record<Id, CanvasViewport> = {};
  for (const [path, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!path || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const { x, y, zoom } = raw as Record<string, unknown>;
    if (typeof x !== "number" || !Number.isFinite(x)) continue;
    if (typeof y !== "number" || !Number.isFinite(y)) continue;
    if (typeof zoom !== "number" || !Number.isFinite(zoom) || zoom <= 0) continue;
    out[path] = { x, y, zoom };
  }
  return Object.keys(out).length ? out : null;
}

const SIDEBAR_TABS: SidebarTab[] = ["files", "search", "tags", "starred", "trash"];

function isSidebarTab(value: unknown): value is SidebarTab {
  return typeof value === "string" && (SIDEBAR_TABS as string[]).includes(value);
}

let backend: FileSystemBackend | null = null;
/** 开着同一个笔记本的其他标签页；与 `backend` 同进退（桌面版 / 手机版没有）。 */
let tabPeers: TabPeers | null = null;

function setTabPeers(next: TabPeers | null): void {
  if (tabPeers !== next) tabPeers?.close();
  tabPeers = next;
}

/** 当前笔记本的文件后端（同步层 attach 要用；没有打开就是 null）。 */
export function activeBackend(): FileSystemBackend | null {
  return backend;
}

/*
 * 「本地落盘了」这件事现在由 `src/fs/writeLog.ts` 统一广播（在所有写入产地共同的下游
 * —— `FileSystemBackend` 上报告）。库层曾经自己有一套 `onLocalFlush`：
 * 它只在 `flushNote()` / `flushAll()` 里发，于是收件箱入库 / 导入迁移 / GitHub 拉取
 * 这些**直写后端**的产地一条都不通知，用户的症状就是「入库后 A 不推送、B 要等手动同步」。
 *
 * 保留两套的代价是**双重触发**（一次落盘排两次去抖），所以那一套已删除。
 */
let meta: WorkspaceMeta = { ...defaultMeta };
/** 上次与磁盘对齐时的 `meta`：和现在的差别就是这个标签页还没落盘的改动。 */
let metaBase: WorkspaceMeta = meta;

function resetMeta(next: WorkspaceMeta): void {
  meta = next;
  metaBase = next;
}

let metaTimer: ReturnType<typeof setTimeout> | null = null;
const writeTimers = new Map<Id, ReturnType<typeof setTimeout>>();
const pendingWrites = new Map<Id, Promise<void>>();
/** 正在写进文件的那一版（写到一半离开页面时，磁盘上可能已经是它）。 */
const writingContents = new Map<Id, string>();
/** 没落盘的正文暂存在哪个键里（`unsavedNotes.ts`）；落盘了就删。 */
const stashKeys = new Map<Id, string>();
const lastSnapshotAt = new Map<Id, number>();
/** Snapshot file names handed out this session, so two clicks in one millisecond differ (D14). */
const snapshotNames = new Map<Id, Set<string>>();
/** Notes whose last snapshot write failed: the next edit retries instead of waiting 3 min (D22). */
const snapshotFailures = new Set<Id>();
/** In-flight snapshot writes; `flushAll` waits for them so closing cannot drop one (D22). */
const pendingSnapshots = new Set<Promise<void>>();
const SNAPSHOT_INTERVAL = 3 * 60_000;
/** Per-note memory of handed-out names; the on-disk check still catches recycled ones. */
const SNAPSHOT_NAME_MEMORY = 200;
/** Backend calls a workspace scan keeps in flight — the walk used to be one IPC call at a time (D25). */
const SCAN_CONCURRENCY = 12;

/* ------------------------------------------------- 占位名笔记的自动改名（停笔 5 秒）

   **文件名就是标题**（`titleOf`）：显示名永远等于文件名 stem，不从正文派生。于是
   「正文标题 → 文件名」只剩这一条通道，而且只走**一次**：

     - 只有**当前文件名是占位名**（`无标题` / `未命名` / `untitled` 及带序号变体）的
       笔记在候选集里。写下第一个标题行、停笔 5 秒后改一次名；改完名字就不再是占位名，
       之后文件名固定，用户想改就手动重命名。不需要记「这篇是占位名出身」之类的状态
       （那种状态只能存在本机，跨设备、重启后都会和文件名对不上）。
     - 只认 H1–H6 标题行（`derivePlaceholderTitle`），不拿正文首行兜底。
     - 光标位置不参与判定（真机教训 2026-10-09：打完标题光标必然停在标题行，那条
       判据让功能永不触发；「用户还在编辑标题」由 5 秒防抖保证）。 */

/** 停笔多久才落盘（窗口内再敲字 = 取消 + 重排，不是排队）。 */
const AUTO_RENAME_DELAY = 5000;
/** 同一篇笔记两次自动改名之间的最小间隔（文件监听 500ms 抖动 + 重扫会反复触发）。 */
const AUTO_RENAME_MIN_INTERVAL = 30_000;
/** 用户显式重命名之后的静默期。 */
const EXPLICIT_RENAME_QUIET_MS = 30_000;
/**
 * 新建笔记的静默期：刚 `createNote()` 的笔记正文还空着，别急着改名。
 *
 * **导入 / 剪藏走的是同一条**：`import.ts` 与 `clip/receive.ts` 落盘后都会 `rescanWorkspace()`，
 * 而 `makeNote()` 的 `createdAt` 取的就是**刚写下去的文件 mtime**，所以「刚导入的笔记」
 * 天然落在本窗口内。代价是：导入 10 秒之后若用户编辑正文，占位名文件会被改名。
 */
const NEW_NOTE_QUIET_MS = 10_000;

/**
 * 瞬态拦截的重试参数。**真机教训 2026-10-09**：排定时器时的预检曾经把「光标在标题行 /
 * 输入法合成中 / 新建静默期」这类**瞬态**拦截当成终态，定时器整个不排 —— 而打字的整个
 * 过程里这些条件必然成立，停笔后没有任何新触发点，功能在它的主场景里（新建 → 打标题 →
 * 停笔等 5 秒）**一次都不会触发**。现在：瞬态失败照排定时器，到点再判；仍不满足就按
 * `AUTO_RENAME_RETRY_MS` 短重试（至多 `AUTO_RENAME_MAX_RETRIES` 次 ≈ 90 秒）；只有
 * **稳定**失败（非占位 / 有 override / 无真标题 / 旧附件引用 / 只读锁…）才直接放弃。
 */
const AUTO_RENAME_RETRY_MS = 2_000;
const AUTO_RENAME_MAX_RETRIES = 45;

/** 测试缝：停笔窗口（真实计时器下 5 秒太慢，测试改成 20ms 之类）。 */
let autoRenameDelay = AUTO_RENAME_DELAY;
/** 待执行的自动改名定时器，按笔记 id 一张表 —— 与 `writeTimers` / `scheduleMeta` 互不取消。 */
const autoRenameTimers = new Map<Id, ReturnType<typeof setTimeout>>();
/** 正在改名途中的笔记：期间再敲字只重排，绝不并发第二个 `move`。 */
const autoRenameInFlight = new Set<Id>();
/**
 * 瞬态拦截原因（`shouldAutoRename` 的返回值）：到点仍不满足就短重试，而不是放弃。
 * 判据清单与 `shouldAutoRename` 逐条对齐；时间窗类条件到期自然放行，所以重试必然收敛。
 */
const AUTO_RENAME_TRANSIENT_REASONS = new Set<string>([
  "新建笔记静默期（10 秒）",
  "刚显式重命名过（30 秒静默期）",
  "新建 preflight 还没落定",
  "输入法合成中",
  "距上次自动改名不足 30 秒",
  "正在改名途中",
]);
/** 每篇笔记已重试的次数（内容一变就清零；防两个笔记互踩无上限空转）。 */
const autoRenameRetries = new Map<Id, number>();
/** 用户显式重命名的时间戳（30 秒静默期）。 */
const explicitRenamedAt = new Map<Id, number>();
/** 同一篇笔记上一次自动改名的时间戳（30 秒最小间隔）。 */
const lastAutoRenameAt = new Map<Id, number>();
/** 界面下推的输入法合成状态：中文输入法合成期间用户可能停顿数秒，不许在这期间搬文件。 */
const editorComposing = new Map<Id, boolean>();

/** 一次自动改名的结果，供测试与排查用（只增不改，测试读它当证据）。 */
export interface AutoRenameOutcome {
  at: number;
  from: Id;
  to: Id | null;
  status: "renamed" | "skipped";
  /** `renamed` 时是落盘名；`skipped` 时是**被哪一条拦下的**（不用猜）。 */
  reason: string;
}
const autoRenameOutcomes: AutoRenameOutcome[] = [];

/** Bumped by every open/close: a slow scan must never publish into a newer workspace (D02). */
let generation = 0;
// 磁盘状态记账收口在 ./fileStates（P0 搬家；P1 升级为含内容溯源的 FileRecord）。
/** In-flight create preflights. Writes wait for them, so a late clash cannot clobber a file (D03). */
const createGuards = new Map<Id, Promise<void>>();
/** Raised while reading a broken state file, surfaced once the workspace state has settled (D10). */
let metaWarning: string | null = null;
/** 已经备份过的那份坏内容：还没被写好之前会反复读到它，备份、提醒一次就够。 */
let corruptState: string | null = null;

export function currentBackend(): FileSystemBackend | null {
  return backend;
}

export function currentWorkspace(): WorkspaceRecord | null {
  return libraryStore.get().workspace;
}

function requireBackend(): FileSystemBackend {
  if (!backend) throw new Error("还没有打开任何笔记本文件夹");
  return backend;
}

export function isWorkspaceOpen(): boolean {
  return backend !== null;
}

/** Surface write failures as toasts without React having to poll the store. */
export function watchLibraryErrors(onError: (message: string) => void): () => void {
  let last = libraryStore.get().error;
  return libraryStore.subscribe(() => {
    const next = libraryStore.get().error;
    if (next && next !== last) onError(next);
    last = next;
  });
}

/* ------------------------------------------------------------------ helpers */

function makeFolder(path: string, mtimeMs: number): Folder {
  return {
    id: path,
    name: baseName(path),
    parentId: parentPath(path) || null,
    createdAt: mtimeMs || Date.now(),
    updatedAt: mtimeMs || Date.now(),
  };
}

/**
 * 一篇笔记的显示名：**永远是文件名去掉扩展名**，不从正文派生。
 *
 * 显示名和文件名只有一个真源，跨设备、外部改名、重扫都天然一致；正文里写什么标题
 * 都不影响侧栏（占位名笔记的自动改名改的是文件名，显示名跟着文件名走）。
 */
function titleOf(path: Id): string {
  return stripExtension(baseName(path));
}

function makeNote(path: string, content: string, mtimeMs: number, options: { starred?: boolean; trashed?: boolean } = {}): Note {
  const stamp = mtimeMs || Date.now();
  // 画布不是 Markdown：不按正文派生标签，正文也**不归一化行尾** ——
  // JSON Canvas 是机器读写的格式，content 必须永远是磁盘原文的镜像，
  // 否则「外部工具改一字节 → 重扫 → 行尾全变」会制造无穷无尽的伪冲突。
  // HTML 页面同一套口径（无标签、正文是磁盘原文镜像）：它是
  // 浏览器读的格式，行尾归一化同样只会制造伪冲突；应用内也从不改写它（只读）。
  if (isCanvasPath(path) || isHtmlPath(path)) {
    return {
      id: path,
      folderId: parentPath(path) || null,
      kind: isCanvasPath(path) ? "canvas" : "html",
      title: titleOf(path),
      content,
      createdAt: stamp,
      updatedAt: stamp,
      openedAt: stamp,
      starred: Boolean(options.starred),
      tags: [],
      trashed: Boolean(options.trashed),
      trashedAt: options.trashed ? stamp : null,
    };
  }
  const text = normalizeEol(content);
  return {
    id: path,
    folderId: parentPath(path) || null,
    kind: "note",
    title: titleOf(path),
    content: text,
    createdAt: stamp,
    updatedAt: stamp,
    openedAt: stamp,
    starred: Boolean(options.starred),
    tags: deriveTags(text),
    trashed: Boolean(options.trashed),
    trashedAt: options.trashed ? stamp : null,
  };
}

/**
 * 换正文，**每次按键都会走**：全文统计（字数）不放这里，由状态栏停笔后自己算
 * （`src/components/noteCounts.ts`）。
 */
function refresh(note: Note, content: string): Note {
  // 画布：与 makeNote 的画布分支同一套口径（tags 空、content 原样）。
  if (noteKind(note) !== "note") {
    return {
      ...note,
      content,
      title: titleOf(note.id),
      tags: [],
    };
  }
  const text = normalizeEol(content);
  return {
    ...note,
    content: text,
    // 正文怎么改都不影响显示名：标题就是文件名。
    title: titleOf(note.id),
    tags: deriveTags(text),
  };
}

function setState(updater: (prev: LibraryState) => LibraryState): void {
  libraryStore.set(updater);
}

function patchNotes(updater: (notes: Record<Id, Note>) => Record<Id, Note>): void {
  setState((prev) => ({ ...prev, notes: updater(prev.notes) }));
}

/**
 * 只换一篇笔记的正文（移动时重算图片引用前缀后同步内存）。
 *
 * 内存与磁盘必须**一起**变：只写盘会让编辑器/预览拿着旧正文继续渲染（图是裂的），
 * 而且下一次 `flushNote` 会把旧正文写回去，等于白改。
 */
function patchNoteContent(id: Id, content: string): void {
  const note = libraryStore.get().notes[id];
  if (!note || note.content === content) return;
  // 内存正文变了一版 —— 同步层的「本地改没改」判据就靠这个序号（见 fileStates 模块头）。
  fileStates.noteEdited(id);
  patchNotes((notes) => ({ ...notes, [id]: { ...note, content } }));
}

function patchFolders(updater: (folders: Record<Id, Folder>) => Record<Id, Folder>): void {
  setState((prev) => ({ ...prev, folders: updater(prev.folders) }));
}

function reportError(error: unknown, message = "写入文件失败"): void {
  console.error("[opennote]", message, error);
  const detail = error instanceof Error ? error.message : String(error);
  setState((prev) => ({ ...prev, error: `${message}：${detail}` }));
}

/* -------------------------------------------------------------- open / scan */

export interface ScanResult {
  notes: Record<Id, Note>;
  folders: Record<Id, Folder>;
  trash: Record<Id, Note>;
  meta: WorkspaceMeta;
  files: number;
  bytes: number;
  /** On-disk stamps per note id, seeded into `fileStates` by open/rescan (D08). */
  stamps: Record<Id, { size: number; mtimeMs: number }>;
}

/**
 * A broken state file used to be silently replaced with defaults (D10). Keep the
 * original bytes next to it so nothing is unrecoverable.
 */
async function backupCorruptState(target: FileSystemBackend, raw: string): Promise<string> {
  const backup = `${STATE_FILE}.corrupt-${Date.now()}`;
  try {
    await target.writeText(backup, raw);
  } catch (error) {
    console.warn("[opennote] 无法备份损坏的状态文件", error);
  }
  return backup;
}

/** 磁盘上的状态文件；`meta` 为 `null` = 没有这个文件，或内容坏了（已备份）。读不出来就抛。 */
async function readStateFile(target: FileSystemBackend): Promise<{ raw: string | undefined; meta: WorkspaceMeta | null }> {
  const raw = await readOptionalText(target, STATE_FILE);
  if (raw === undefined) return { raw, meta: null };
  try {
    const parsed = JSON.parse(raw) as Partial<WorkspaceMeta>;
    const sidebarTab = parsed.ui?.sidebarTab;
    const canvasViewport = readCanvasViewports(parsed.canvasViewport);
    corruptState = null;
    return {
      raw,
      meta: {
        version: 1,
        starred: Array.isArray(parsed.starred) ? parsed.starred.map(String) : [],
        expanded: Array.isArray(parsed.expanded) ? parsed.expanded.map(String) : [],
        lastOpened: parsed.lastOpened ? String(parsed.lastOpened) : null,
        ...(isSidebarTab(sidebarTab) ? { ui: { sidebarTab } } : {}),
        ...(canvasViewport ? { canvasViewport } : {}),
      },
    };
  } catch (error) {
    if (raw !== corruptState) {
      const backup = await backupCorruptState(target, raw);
      corruptState = raw;
      metaWarning = `原文件已备份为 ${backup}`;
      console.warn("[opennote] 笔记本状态文件无法解析", backup, error);
    }
    return { raw, meta: null };
  }
}

/** 打开笔记本时用：读不出来、坏了都回落默认状态。上次离开时没来得及落盘的改动（`unsavedMeta.ts`）一并叠上。 */
async function readMeta(target: FileSystemBackend, workspaceId: string): Promise<WorkspaceMeta> {
  try {
    return await withPathExclusive(target, [STATE_FILE], async (files) => {
      const { meta: onDisk } = await readStateFile(files);
      if (!onDisk && metaWarning) metaWarning += "，本次使用默认状态";
      return applyUnsavedMeta(onDisk ?? defaultMeta, readUnsavedMeta(workspaceId));
    });
  } catch (error) {
    // A state file that cannot be read (locked, EACCES, a directory in its
    // place) must not take the whole notebook down with it (D26).
    console.warn("[opennote] 无法读取笔记本状态文件", error);
    metaWarning = "状态文件无法读取，本次使用默认状态";
    return { ...defaultMeta };
  }
}

/**
 * 把磁盘那一版里几个标签页共有的部分（星标、画布视口）收进来，这个标签页在 `since` 之后改的留着。
 * 展开的文件夹、侧栏页签、上次打开的笔记是各标签页自己的界面，不跟着别人变。
 */
function adoptSharedMeta(disk: WorkspaceMeta, since: WorkspaceMeta): void {
  const { starred, canvasViewport } = mergeMeta(since, meta, disk);
  meta = { ...meta, starred, canvasViewport };
  const marked = new Set(starred);
  if (Object.values(libraryStore.get().notes).every((note) => note.starred === marked.has(note.id))) return;
  patchNotes((notes) =>
    Object.fromEntries(
      Object.entries(notes).map(([id, note]) => [id, note.starred === marked.has(id) ? note : { ...note, starred: marked.has(id) }]),
    ),
  );
}

/** 磁盘上的状态文件可能变了：重读一次。和落盘排队，读到的不会是比 `metaBase` 还旧的一版。 */
async function refreshMeta(target: FileSystemBackend): Promise<void> {
  try {
    await withPathExclusive(target, [STATE_FILE], async (files) => {
      const { meta: onDisk } = await readStateFile(files);
      if (backend !== target || !onDisk) return;
      const latest = applyUnsavedMeta(onDisk, readUnsavedMeta(currentWorkspace()!.id));
      adoptSharedMeta(latest, metaBase);
      metaBase = { ...metaBase, starred: latest.starred, canvasViewport: latest.canvasViewport };
    });
  } catch (error) {
    console.warn("[opennote] 无法读取笔记本状态文件", error);
    metaWarning = "状态文件无法读取";
  }
}

/** One directory of a scan; `entries` keeps the order `list()` returned. */
interface ScanDir {
  path: string;
  inTrash: boolean;
  entries: EntryInfo[];
  listed: boolean;
}

/** Run `work` over `items` with at most `limit` calls in flight (D25). */
async function forEachLimited<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor;
      if (index >= items.length) return;
      cursor += 1;
      await work(items[index]);
    }
  });
  await Promise.all(workers);
}

/**
 * Read the folder on disk into memory. Directories are discovered level by
 * level and notes are read afterwards, both with a bounded number of backend
 * calls in flight: the old walk awaited every `list()` and `readText()` before
 * issuing the next one, i.e. one IPC round trip per file (D25). The published
 * records are still emitted in the same depth-first order as before, and a
 * directory or note that cannot be read is still skipped with a warning.
 */
export async function scanWorkspace(target: FileSystemBackend, workspaceId: string): Promise<ScanResult> {
  const tree = await scanTree(target);
  const workspaceMeta = await readMeta(target, workspaceId);
  for (const path of workspaceMeta.starred) {
    if (tree.notes[path]) tree.notes[path] = { ...tree.notes[path], starred: true };
  }
  return { ...tree, meta: workspaceMeta };
}

async function scanTree(target: FileSystemBackend): Promise<Omit<ScanResult, "meta">> {
  const notes: Record<Id, Note> = {};
  const folders: Record<Id, Folder> = {};
  const trash: Record<Id, Note> = {};
  const stamps: Record<Id, { size: number; mtimeMs: number }> = {};
  let files = 0;
  let bytes = 0;

  const children = new Map<Id, ScanDir>();
  const root: ScanDir = { path: "", inTrash: false, entries: [], listed: false };

  const listDir = async (node: ScanDir): Promise<void> => {
    try {
      node.entries = await target.list(node.path);
      node.listed = true;
    } catch (error) {
      console.warn("[opennote] 无法读取目录", node.path || "/", error);
    }
  };

  // Phase 1: discover the tree. Each wave lists its directories concurrently.
  const discover = async (start: ScanDir): Promise<void> => {
    let wave: ScanDir[] = [start];
    while (wave.length) {
      await forEachLimited(wave, SCAN_CONCURRENCY, listDir);
      const next: ScanDir[] = [];
      for (const node of wave) {
        if (!node.listed) continue;
        for (const entry of node.entries) {
          if (entry.kind !== "directory") continue;
          const path = joinPath(node.path, entry.name);
          if (!node.inTrash && isOutsideNoteTree(path)) continue;
          const child: ScanDir = { path, inTrash: node.inTrash, entries: [], listed: false };
          children.set(path, child);
          next.push(child);
        }
      }
      wave = next;
    }
  };

  await discover(root);
  // The trash keeps whatever layout it was given, so it is walked on its own —
  // after the main tree, exactly like the recursive walk it replaces.
  let trashRoot: ScanDir | null = null;
  if (await target.exists(TRASH_DIR)) {
    trashRoot = { path: TRASH_DIR, inTrash: true, entries: [], listed: false };
    children.set(TRASH_DIR, trashRoot);
    await discover(trashRoot);
  }

  // Phase 2: read every markdown file, again with bounded concurrency.
  const pending: { path: Id; size: number; mtimeMs: number }[] = [];
  for (const node of [root, ...children.values()]) {
    if (!node.listed) continue;
    for (const entry of node.entries) {
      if (entry.kind !== "file") continue;
      const path = joinPath(node.path, entry.name);
      // 画布、HTML 页面与笔记同一待遇：一并读入内存（makeNote 按扩展名分派 kind）。
      // 例外：超过扫描上限的 HTML 不读 —— Phase 3 里 contents 没有它，自然不会成为一篇笔记。
      if (isNoteFilePath(path) && !(isHtmlPath(path) && entry.size > MAX_HTML_SCAN_BYTES)) {
        pending.push({ path, size: entry.size, mtimeMs: entry.mtimeMs });
      }
    }
  }
  const contents = new Map<Id, string>();
  await forEachLimited(pending, SCAN_CONCURRENCY, async (item) => {
    try {
      contents.set(item.path, await target.readText(item.path));
    } catch (error) {
      console.warn("[opennote] 无法读取笔记", item.path, error);
    }
  });

  // Phase 3: publish in depth-first order, without touching the backend again.
  const emit = (node: ScanDir): void => {
    if (!node.listed) return;
    for (const entry of node.entries) {
      const path = joinPath(node.path, entry.name);
      if (entry.kind === "directory") {
        const child = children.get(path);
        if (!child) continue;
        if (!node.inTrash) folders[path] = makeFolder(path, entry.mtimeMs);
        emit(child);
        continue;
      }
      if (!isNoteFilePath(path)) continue;
      const content = contents.get(path);
      if (content === undefined) continue;
      files += 1;
      bytes += entry.size || content.length;
      const note = makeNote(path, content, entry.mtimeMs, { trashed: node.inTrash });
      stamps[path] = { size: entry.size || content.length, mtimeMs: entry.mtimeMs || note.updatedAt };
      if (node.inTrash) trash[path] = note;
      else notes[path] = note;
    }
  };
  emit(root);
  if (trashRoot) emit(trashRoot);

  return { notes, folders, trash, files, bytes, stamps };
}

/** Restore the workspace the user had open last time. */
export async function initLibrary(): Promise<void> {
  if (libraryStore.get().ready || libraryStore.get().loading) return;
  const record = activeWorkspaceRecord();
  if (!record) {
    setState((prev) => ({ ...prev, ready: true }));
    return;
  }
  try {
    await openWorkspace(record, { silent: true });
  } catch (error) {
    console.warn("[opennote] 上次的笔记本打不开了", error);
    setState((prev) => ({
      ...prev,
      ready: true,
      workspace: null,
      error: error instanceof Error ? error.message : "无法打开上次的笔记本",
    }));
  }
}

/** Surface a warning collected while scanning, once the new state is in place (D10). */
function flushMetaWarning(): void {
  if (!metaWarning) return;
  const warning = metaWarning;
  metaWarning = null;
  reportError(new Error(warning), "笔记本状态文件损坏");
}

export async function openWorkspace(
  record: WorkspaceRecord,
  options: { silent?: boolean; requestPermission?: boolean } = {},
): Promise<void> {
  const myGen = ++generation;
  // The notebook being replaced must not deliver change notifications into the
  // next one (a failed open leaves no watcher behind either) — see D02/D08.
  stopWatching();
  stopWarmingSearchText();
  setState((prev) => ({ ...prev, loading: true, error: null }));
  // The notebook that is being replaced is only abandoned once its edits are on
  // disk; a failure before that point must not throw them away.
  let flushed = false;
  // 扫描之前就开始收：扫到一半时别的标签页保存的，扫完再补上。
  const peers = joinTabPeers(record);
  try {
    await flushAll();
    await flushMeta();
    flushed = true;
    corruptState = null;
    const resolved = observeWrites(await resolveBackend(record, options.requestPermission ?? false), { exclusive: peers?.exclusive });
    const scanned = await scanWorkspace(resolved, record.id);
    const unsaved = await planUnsavedNotes(resolved, record.id, scanned);
    // A newer open/close won the race: dropping this result beats publishing a
    // stale tree (and later writing its notes into the wrong folder) — see D02.
    if (myGen !== generation) return;
    backend = resolved;
    // The throttle keys are note paths, and the same path in another notebook
    // is a different note, so nothing may carry over (D22).
    resetWorkspaceTransients();
    resetMeta(scanned.meta);
    fileStates.seedFromScan(scanned);
    for (const [id, key] of unsaved.keys) {
      fileStates.noteEdited(id);
      stashKeys.set(id, key);
    }
    setActiveWorkspace(record.id);
    setState((prev) => ({
      ...prev,
      ready: true,
      loading: false,
      workspace: record,
      notes: { ...scanned.notes, ...unsaved.notes },
      folders: { ...unsaved.folders, ...scanned.folders },
      trash: { ...scanned.trash, ...unsaved.trash },
      dirty: Object.fromEntries([...unsaved.keys.keys()].map((id) => [id, true as const])),
      error: null,
      lastSavedAt: Date.now(),
      stats: { files: scanned.files, bytes: scanned.bytes },
    }));
    patchUi({
      expanded: meta.expanded,
      tabs: [],
      activeId: null,
      ...(meta.ui ? { sidebarTab: meta.ui.sidebarTab } : {}),
    });
    const last = meta.lastOpened && libraryStore.get().notes[meta.lastOpened] ? meta.lastOpened : null;
    if (last) openNote(last);
    warmSearchText(notesArray());
    setTabPeers(peers);
    peers?.start(refreshFromTabs);
    if (!options.silent) {
      await ensureWorkspaceScaffold(resolved);
    }
    flushMetaWarning();
    if (readUnsavedMeta(record.id).length > 0) scheduleMeta(0);
    void settleUnsavedNotes(unsaved);
    startWatching(record.location);
    void resolved.removeAbandonedTemps?.();
  } catch (error) {
    if (myGen === generation) {
      stopWatching();
      stopWarmingSearchText();
      if (flushed) {
        // A failed open must not leave a live backend behind a "no notebook"
        // UI: the next keystroke would land in a folder nobody can see (D26).
        backend = null;
        setTabPeers(null);
        resetMeta({ ...defaultMeta });
        resetWorkspaceTransients();
        setState(() => ({
          ...emptyState,
          ready: true,
          error: error instanceof Error ? error.message : "无法打开笔记本",
        }));
      } else {
        setState((prev) => ({ ...prev, loading: false, ready: true }));
        // 没换成，人还在原来的笔记本里：开头停掉的预热接着做。
        warmSearchText(notesArray());
      }
    }
    throw error;
  } finally {
    if (tabPeers !== peers) peers?.close();
  }
}

/** 上次离开时没存下的正文，这次打开要怎么处理。 */
interface UnsavedNotesPlan {
  /** 放回编辑器、接着保存的：笔记（按所在的桶）和各自暂存的键。 */
  notes: Record<Id, Note>;
  trash: Record<Id, Note>;
  keys: Map<Id, string>;
  /** 要补出来的文件夹节点。 */
  folders: Record<Id, Folder>;
  /** 其中文件已经不在了、要重新写出来的。 */
  recreated: Id[];
  /** 不能放回去、只能进历史的。 */
  outdated: UnsavedNote[];
  /** 磁盘上那一篇读不出来：暂存的不动，下次打开再说。 */
  unreadable: { path: Id; error: unknown }[];
}

/**
 * 逐篇核对上次没存下的正文（`unsavedNotes.ts`）：
 *
 * - 磁盘上还是当时那一版 → 放回编辑器，接着保存；
 * - 磁盘上已经是这份正文 → 存好了，删掉暂存；
 * - 磁盘上是别的内容 → **磁盘赢**（D3）：现在没有人在打这几个字，磁盘那一版更新。没存的进历史并提示；
 * - 文件不在了（被改名、移动、删除）→ 在原来的位置写回来并提示，与「正在打字时文件被移走」一样；
 * - 新建后还没写过盘的 → 照新建处理，名字被占了就让位。
 *
 * 几个标签页各留了一份同一篇：最后存的放回编辑器，其余的进历史。
 */
async function planUnsavedNotes(target: FileSystemBackend, workspaceId: string, scanned: ScanResult): Promise<UnsavedNotesPlan> {
  const plan: UnsavedNotesPlan = { notes: {}, trash: {}, keys: new Map(), folders: {}, recreated: [], outdated: [], unreadable: [] };
  for (const unsaved of readUnsavedNotes(workspaceId)) {
    const { path, text, saved, writing, savedAt } = unsaved;
    const bucket = path.startsWith(`${TRASH_DIR}/`) ? "trash" : "notes";
    const resume = (id: Id, note: Note): void => {
      plan[bucket][id] = { ...note, updatedAt: savedAt };
      plan.keys.set(id, unsaved.key);
    };
    const resumed = plan[bucket][path];
    if (resumed && saved !== null) {
      if (resumed.content === text) dropStash(unsaved.key);
      else plan.outdated.push(unsaved);
      continue;
    }
    const known = scanned[bucket][path];
    let disk: string | undefined;
    try {
      disk = known ? known.content : await readOptionalText(target, path);
    } catch (error) {
      plan.unreadable.push({ path, error });
      continue;
    }
    // 不区分大小写的磁盘上，只改了大小写的改名之后旧名字照样读得到：认现在的名字。
    const id = known || disk === undefined ? path : (Object.keys(scanned[bucket]).find((other) => other.toLowerCase() === path.toLowerCase()) ?? path);
    if (disk !== undefined && normalizeEol(disk) === normalizeEol(text)) {
      dropStash(unsaved.key);
    } else if (disk !== undefined && [saved, writing].some((version) => version !== null && normalizeEol(version) === normalizeEol(disk))) {
      resume(id, refresh(scanned[bucket][id] ?? makeNote(id, disk, savedAt), text));
    } else if (saved === null) {
      const taken = new Set([...Object.keys(scanned[bucket]), ...Object.keys(plan[bucket])]);
      const free = await resolveAvailablePath(target, uniquePath(path, taken), taken);
      resume(free, makeNote(free, text, savedAt, { trashed: bucket === "trash" }));
    } else if (disk === undefined) {
      resume(path, makeNote(path, text, savedAt, { starred: scanned.meta.starred.includes(path), trashed: bucket === "trash" }));
      plan.recreated.push(path);
    } else {
      plan.outdated.push({ ...unsaved, path: id });
    }
  }
  for (const folder of Object.keys(plan.notes).flatMap(ancestorPaths)) plan.folders[folder] = makeFolder(folder, Date.now());
  return plan;
}

/** 笔记本打开之后：放回编辑器的存下去，过时的进历史，读不出来的报错。 */
async function settleUnsavedNotes(plan: UnsavedNotesPlan): Promise<void> {
  for (const { path, error } of plan.unreadable) reportError(error, `「${titleOf(path)}」读不出来，上次没存的字还留着`);
  for (const id of plan.recreated) notify(`「${titleOf(id)}」已被移走或删除，上次没存的字写回来了`, { duration: 6000 });
  // 写不下去时 `flushNote` 自己会报错，暂存的那份也还在。
  for (const id of plan.keys.keys()) void flushNote(id).catch(() => undefined);
  for (const { key, path, text } of plan.outdated) {
    if (text.trim() !== "") {
      if (!(await writeSnapshot(path, text, "before-disk"))) continue;
      notify(`「${titleOf(path)}」在别处改过，上次没存的字在历史版本里`, { duration: 6000 });
    }
    dropStash(key);
  }
}

/**
 * 离开页面：把还没落盘的正文同步暂存一份。返回是不是都存下了。
 * 存不下的报出来，能不能走由调用方决定。
 */
function stashUnsavedNotes(): boolean {
  if (!backend) return true;
  const { notes, trash, dirty } = libraryStore.get();
  const workspaceId = currentWorkspace()!.id;
  let complete = true;
  for (const id of stashKeys.keys()) if (!dirty[id]) dropStashOf(id);
  for (const id of Object.keys(dirty)) {
    const note = notes[id] ?? trash[id];
    if (!note) {
      dropStashOf(id);
      continue;
    }
    try {
      const unsaved = { path: id, text: note.content, saved: fileStates.get(id)?.content ?? null, writing: writingContents.get(id) ?? null };
      stashKeys.set(id, stashUnsavedNote(workspaceId, unsaved, stashKeys.get(id)));
    } catch (error) {
      complete = false;
      reportError(error, `「${note.title}」还没存好，浏览器也暂存不下，先别离开`);
    }
  }
  return complete;
}

function dropStashOf(id: Id): void {
  const key = stashKeys.get(id);
  if (key === undefined) return;
  dropStash(key);
  stashKeys.delete(id);
}

/** Drop everything that only means something while one notebook is open (D22/D26). */
function resetWorkspaceTransients(): void {
  // 磁盘状态记账也在这里清：同一路径在另一个笔记本是**另一篇笔记**，A 库的记录
  // 绝不能参与 B 库的「外部改动」判定（否则会把 A 的正文当 B 的前像，D22 实测）。
  fileStates.clear();
  lastSnapshotAt.clear();
  snapshotNames.clear();
  snapshotFailures.clear();
  createGuards.clear();
  stashKeys.clear();
  for (const timer of writeTimers.values()) clearTimeout(timer);
  writeTimers.clear();
  // 自动改名与写盘同层：离开笔记本时未到点的定时器一律取消（否则它会在下一个笔记本上开火）。
  for (const timer of autoRenameTimers.values()) clearTimeout(timer);
  autoRenameTimers.clear();
  autoRenameInFlight.clear();
  autoRenameRetries.clear();
  explicitRenamedAt.clear();
  lastAutoRenameAt.clear();
  editorComposing.clear();
  autoRenameDelay = AUTO_RENAME_DELAY;
}

/** Make sure the workspace has the folders the notebook expects. */
async function ensureWorkspaceScaffold(target: FileSystemBackend): Promise<void> {
  await target.mkdir(ASSETS_DIR).catch(() => undefined);
  await target.mkdir(META_DIR).catch(() => undefined);
}

/* ------------------------------------------------------------------ watching */

/**
 * D08, second half: the main process watches the workspace folder and tells us
 * when something changed outside the app (editor, sync client, git). Its own
 * debounce is 450ms, so this layer only waits for the writes to settle before
 * reading — two layers, not a chain of them.
 */
const WATCH_DEBOUNCE_MS = 500;

/** Unsubscribe function of the current `fs.onWorkspaceChanged` listener. */
let watchUnsubscribe: (() => void) | null = null;
/** Absolute root we are currently watching; also filters foreign events. */
let watchedRoot: string | null = null;
/** Pending debounce timer for a change notification. */
let watchTimer: ReturnType<typeof setTimeout> | null = null;
/** A rescan is in flight; further notifications only ask for one trailing pass. */
let watchRescanRunning = false;
let watchRescanQueued = false;

/** The main process reports absolute paths; Windows/macOS compare case-insensitively. */
function sameRoot(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  const normalize = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return normalize(a) === normalize(b);
}

/**
 * Subscribe to external changes of `root` and ask the main process to watch the
 * folder. Older preloads and the browser fallback have no such API, so this is a
 * silent no-op there (D08 must not change the startup path).
 *
 * 非桌面后端（fsa/capacitor）没有监听源：窗口重新聚焦（浏览器切回标签页、手机从
 * 后台回来）时重扫一次，作为这两个端唯一可用的「外部改动」信号。opfs 除外——
 * 只有应用自己会写它：这个标签页写的有 I1，其他标签页写的由它们广播路径过来
 * （`tabPeers.ts`），聚焦刷新纯浪费。
 */
function startWatching(root: string): void {
  stopWatching();
  const bridge = desktopBridge();
  const fs = bridge?.fs;
  const unsubscribers: Array<() => void> = [];
  const hasWatcherApi = typeof fs?.watchWorkspace === "function" && typeof fs.onWorkspaceChanged === "function";
  watchedRoot = root;
  if (hasWatcherApi) {
    unsubscribers.push(
      fs.onWorkspaceChanged((changed) => {
        // The event is broadcast to every window: ignore other notebooks.
        // v2 载荷带变化路径 → 按路径增量刷新（成本 ∝ 变化文件数）；拿不到路径
        // （旧载荷/平台不给文件名）→ 整库重扫兜底。
        const root = typeof changed === "string" ? changed : (changed?.root ?? "");
        if (!sameRoot(root, watchedRoot)) return;
        const target = backend;
        const changes = typeof changed === "string" ? null : (changed?.changes ?? null);
        /*
         * 外部改动同样是「有字节落盘了」，要告诉同步层 —— 否则用别的编辑器 / Finder /
         * git 改过的文件只会刷新界面，**不会推上去**（直到下一次碰巧有应用内保存）。
         * 主进程已滤掉应用自己经 IPC 写的路径，这里不会把同步自己的拉取再报一遍。
         */
        if (!target || !changes || changes.length === 0) {
          reportUnknownWorkspaceWrite();
          scheduleWatchRescan();
          return;
        }
        reportWorkspaceWrite({ paths: changes.map((change) => change.path), content: true });
        queuePathRefresh(target, changes);
      }),
    );
    void fs.watchWorkspace(root).catch((error) => {
      console.warn("[opennote] 无法监听工作区变化", error);
    });
  } else if (
    backend?.kind !== "opfs" &&
    typeof window !== "undefined" &&
    typeof window.addEventListener === "function" &&
    typeof document !== "undefined"
  ) {
    const onFocus = () => {
      if (document.visibilityState !== "visible") return;
      scheduleWatchRescan();
      // 不在前台期间文件可能被别的应用改过（同上：同步层自己核对本地再决定推不推）。
      reportUnknownWorkspaceWrite();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    unsubscribers.push(() => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    });
  }
  if (unsubscribers.length === 0) return;
  watchUnsubscribe = () => {
    for (const off of unsubscribers) off();
  };
}

/** Drop the listener, the pending rescan and the main-process watcher. */
function stopWatching(): void {
  if (watchTimer) {
    clearTimeout(watchTimer);
    watchTimer = null;
  }
  // A trailing pass that was queued for a notebook we just left is meaningless.
  watchRescanQueued = false;
  const unsubscribe = watchUnsubscribe;
  watchUnsubscribe = null;
  if (unsubscribe) {
    try {
      unsubscribe();
    } catch (error) {
      console.warn("[opennote] 退订工作区变更失败", error);
    }
  }
  const root = watchedRoot;
  watchedRoot = null;
  if (!root) return;
  const bridge = desktopBridge();
  if (typeof bridge?.fs?.unwatchWorkspace !== "function") return;
  void bridge.fs.unwatchWorkspace(root).catch((error) => {
    console.warn("[opennote] 取消监听工作区失败", error);
  });
}

function scheduleWatchRescan(): void {
  if (watchTimer) clearTimeout(watchTimer);
  watchTimer = setTimeout(() => {
    watchTimer = null;
    void runWatchRescan();
  }, WATCH_DEBOUNCE_MS);
  watchTimer.unref?.();
}

/**
 * A sync client can touch hundreds of files in a second. Only one rescan runs at
 * a time; everything that arrives meanwhile collapses into a single trailing
 * pass, so a storm never queues up a backlog of scans.
 */
async function runWatchRescan(): Promise<void> {
  if (watchRescanRunning) {
    watchRescanQueued = true;
    return;
  }
  watchRescanRunning = true;
  try {
    do {
      watchRescanQueued = false;
      await rescanWorkspace();
    } while (watchRescanQueued);
  } catch (error) {
    console.warn("[opennote] 重扫工作区失败", error);
  } finally {
    watchRescanRunning = false;
  }
}

/**
 * 按路径增量刷新（P2a）：v2 事件只重读变化的文件，不再整库重扫——
 * 外部事件的处理成本 ∝ 变化的文件数，与库的总大小无关（D7）。
 *
 * 处置与 flushNote 的保存前检查同源（`reconcileExternalChange`，磁盘赢 D3）：
 *   - 干净笔记被外部改了 → 直接采纳磁盘（编辑器重载保光标），不占前像；
 *   - dirty 笔记被外部改了 → 没开同步：未保存文本进隐藏前像，然后采纳磁盘；
 *     开着同步：编辑器内容不动，两版记成一条冲突；
 *   - 磁盘上还是我们自己写的上一版（自写过滤漏网）→ 我的赢，照常走保存；
 *   - 新 .md → 入树（父目录节点一并补）；已知笔记消失 → 出树并关标签。
 *
 * 兜底：一次事件批超过 PATH_REFRESH_LIMIT（git checkout 这类风暴）、拿不到路径、
 * 或处理中出任何错 → 退回一次整库重扫（rescanWorkspace）。
 */
const PATH_REFRESH_LIMIT = 50;
let pathRefreshTail: Promise<void> = Promise.resolve();

function queuePathRefresh(target: FileSystemBackend, changes: WorkspaceFileChange[]): void {
  pathRefreshTail = pathRefreshTail
    .then(() => refreshPaths(target, changes))
    .catch((error) => {
      console.warn("[opennote] 按路径刷新失败，退回整库重扫", error);
      void rescanWorkspace().catch(() => undefined);
    });
}

/**
 * **远端落盘之后显式驱动 UI 刷新**（P0）。
 *
 * 两条硬要求：
 * 1. **不能等 watcher** —— 桌面端的主进程 watcher 会把「应用自己经 IPC 写过的路径」
 *    在 1.5 秒窗口内过滤掉（`electron/main.cjs` 的 `SELF_WRITE_WINDOW_MS`），而远端拉取
 *    落盘走的正是同一条 IPC。等它等于等一个不会来的事件。
 * 2. **不能整库重扫** —— `rescanWorkspace()` 的成本是 O(库)，而一次同步往往只动几篇；
 *    这里按路径重读，成本 ∝ 变化的文件数（与 `D7` 同一条纪律）。
 *
 * 传进来的路径**必须是工作区相对路径**（与 `WorkspaceFileChange.path` 同一方言）。
 * 不存在的路径按「外部删除」处理，但只有**已知笔记**才会出树（不会误建/误删节点）。
 * 超过 `PATH_REFRESH_LIMIT` 条时自动退回整库重扫（内部兜底，调用方不用管）。
 */
export function applyExternalPaths(paths: readonly string[], options: { type?: WorkspaceFileChange["type"] } = {}): Promise<void> {
  const target = backend;
  if (!target) return Promise.resolve();
  const seen = new Set<string>();
  const changes: WorkspaceFileChange[] = [];
  for (const raw of paths) {
    const path = normalizePath(raw);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    changes.push({ path, type: options.type ?? "update" });
  }
  if (changes.length === 0) return Promise.resolve();
  queuePathRefresh(target, changes);
  // 返回的是「这一批处理完」的句柄：调用方 await 它即可知道 UI 已经刷新过一轮。
  const tail = pathRefreshTail;
  return tail;
}

/** 别的标签页在磁盘上动了这些路径。返回其中还有没落盘内容的。 */
async function refreshFromTabs({ paths, created }: TabChanges): Promise<string[]> {
  // 文件夹改名 / 删除、清空回收站只报目录自己的路径，里面的笔记得重扫才知道去哪了。
  const { folders } = libraryStore.get();
  if (paths.some((path) => path === TRASH_DIR || (folders[path] !== undefined && !created.has(path)))) await rescanWorkspace();
  else {
    await applyExternalPaths(paths);
    if (backend && paths.includes(STATE_FILE)) {
      await refreshMeta(backend);
      flushMetaWarning();
    }
  }
  return paths.filter((path) => libraryStore.get().dirty[path]);
}

/** 这条路径在磁盘上是不是**目录**（看父目录的列表；读不到就当不是）。 */
async function isDirectoryEntry(target: FileSystemBackend, path: string): Promise<boolean> {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const entries = await target.list(parentPath(path) || "").catch(() => null);
  return entries?.some((entry) => entry.name === name && entry.kind === "directory") ?? false;
}

/** 这一批里「只差大小写」的路径：别的设备只改了大小写的改名会同时带来旧名和新名。 */
function caseVariantPaths(paths: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const { a, b } of findCaseFoldCollisions(paths)) out.add(a).add(b);
  return out;
}

/** 逐级核对目录列表里的真名：大小写也一致才算这条路径存在。 */
async function isExactPath(target: FileSystemBackend, path: string): Promise<boolean> {
  let parent = "";
  for (const segment of path.split("/")) {
    const entries = await target.list(parent);
    if (!entries.some((entry) => normalizeNfc(entry.name) === normalizeNfc(segment))) return false;
    parent = joinPath(parent, segment);
  }
  return true;
}

async function refreshPaths(target: FileSystemBackend, changes: WorkspaceFileChange[]): Promise<void> {
  const myGen = generation;
  if (backend !== target) return;
  // 画布与笔记同集：外部新建的 .canvas 若掉进下面的「目录」分支，会被当成
  // 文件夹节点挂进树里（exists() 对文件也答 true）。
  const md = changes.filter((change) => isNoteFilePath(change.path));
  const images = changes.filter(
    (change) =>
      change.type !== "delete" && isImagePath(change.path) && !change.path.startsWith(`${META_DIR}/`),
  );
  const dirs = changes.filter(
    (change) =>
      !isNoteFilePath(change.path) &&
      !isImagePath(change.path) &&
      !isOutsideNoteTree(change.path) &&
      change.type !== "delete",
  );
  // 图片落地不会改笔记正文：必须主动预热 URL，才能让已显示「图片未找到」的 widget 重试。
  // 批量发布一次，避免同步落地几十张图时逐个触发编辑器装饰重建。
  if (images.length > 0) {
    const { ensureImageUrls } = await import("./assets");
    if (myGen !== generation || backend !== target) return;
    await ensureImageUrls([...new Set(images.map((change) => change.path))]);
  }
  if (md.length > PATH_REFRESH_LIMIT) {
    await rescanWorkspace();
    return;
  }
  const recased = caseVariantPaths(md.map((change) => change.path));
  for (const change of md) {
    if (myGen !== generation || backend !== target) return;
    const id = change.path;
    const known = libraryStore.get().notes[id] ?? libraryStore.get().trash[id];
    // 大小写不敏感的磁盘上，改名后旧名仍然「存在」（就是新名那一份）：这种路径要看目录里的真名。
    const exists =
      (await target.exists(id).catch(() => false)) && (!recased.has(id) || (await isExactPath(target, id)));
    if (!exists) {
      // 远端删了它，而编辑器里还有没落盘的字：和「远端改了」一样保留，不能连字一起出树。
      if (known && libraryStore.get().dirty[id] && (await keepUnsavedBuffer(id)) !== "disk-wins") continue;
      if (known) {
        // 外部删除：出树、关标签、清记录。历史快照留在磁盘上（purge 才真正删）。
        setState((prev) => {
          const notes = { ...prev.notes };
          delete notes[id];
          const trash = { ...prev.trash };
          delete trash[id];
          return { ...prev, notes, trash };
        });
        fileStates.delete(id);
        closeTab(id);
        reconcileTabs();
      }
      continue;
    }
    const stat = await target.stat(id).catch(() => null);
    // 超大 HTML 页面：与 scanWorkspace 同一条上限，不读入内存。已在树里的（外部把它撑大的）
    // 同步出树 —— 全量重扫对它的结论也是「不是一篇」，两条路径必须一致。
    if (stat !== null && isHtmlPath(id) && stat.size > MAX_HTML_SCAN_BYTES) {
      if (known) {
        console.warn("[opennote] HTML 页面超过扫描上限，未载入", id, stat.size);
        setState((prev) => {
          const notes = { ...prev.notes };
          delete notes[id];
          const trash = { ...prev.trash };
          delete trash[id];
          return { ...prev, notes, trash };
        });
        fileStates.delete(id);
        closeTab(id);
        reconcileTabs();
      }
      continue;
    }
    const onDisk = stat === null ? null : await target.readText(id).catch(() => null);
    if (stat === null || onDisk === null) continue;
    if (known) {
      const dirty = Boolean(libraryStore.get().dirty[id]);
      if (!dirty) {
        // 干净：磁盘为准，直接采纳（不占前像——旧版本本就在历史里）。
        adoptExternal(id, onDisk, stat);
        continue;
      }
      await settleDirtyNote(target, id);
      continue;
    }
    // 同步把远端删掉的笔记移到了这里（`trash.ts`），或另一个标签页删的（`tabPeers.ts`）。
    if (id.startsWith(`${TRASH_DIR}/`)) {
      const trashed = { ...makeNote(id, onDisk, stat.mtimeMs, { trashed: true }), trashedAt: Date.now() };
      setState((prev) => ({ ...prev, trash: { ...prev.trash, [id]: trashed } }));
      fileStates.adoptFromDisk(id, onDisk, stat);
      continue;
    }
    // 新笔记：入树（父目录节点一并补，与 restoreNote 同款）。
    const note = makeNote(id, onDisk, stat.mtimeMs, { starred: meta.starred.includes(id) });
    patchNotes((notes) => ({ ...notes, [id]: note }));
    for (const ancestor of ancestorPaths(id)) {
      if (!libraryStore.get().folders[ancestor]) {
        patchFolders((folders) => ({ ...folders, [ancestor]: makeFolder(ancestor, Date.now()) }));
      }
      expandFolder(ancestor);
    }
    fileStates.adoptFromDisk(id, onDisk, stat);
  }
  // 文件夹只改了大小写：旧写法的节点要去掉，磁盘上已经没有它（目录里的真名换了）。
  const staleFolders: string[] = [];
  for (const folder of new Set([...recased].flatMap((path) => ancestorPaths(path)))) {
    if (libraryStore.get().folders[folder] && !(await isExactPath(target, folder))) staleFolders.push(folder);
  }
  if (myGen !== generation || backend !== target) return;
  if (staleFolders.length > 0) {
    patchFolders((folders) => Object.fromEntries(Object.entries(folders).filter(([id]) => !staleFolders.includes(id))));
  }
  // 非 md 的新增目录（外部建了个空文件夹）：补个节点，树里看得见。目录删除不处理
  //（纯装饰性，下一次全量重扫自会清）。
  for (const change of dirs) {
    if (myGen !== generation || backend !== target) return;
    if (change.type === "delete") continue;
    if (libraryStore.get().folders[change.path]) continue;
    if (!(await target.exists(change.path).catch(() => false))) continue;
    /*
     * ★ `exists()` 对文件也答 true —— 同步拉下来的图片、`.py`、`Dockerfile` 都会走到这里，
     * 不再确认一次「它真是目录」，侧栏就会冒出一个叫 `1.py` 的文件夹。
     * `stat()` 对目录不受保证（D33），所以看父目录的列表里它是不是 directory。
     */
    if (!(await isDirectoryEntry(target, change.path))) continue;
    patchFolders((folders) => ({ ...folders, [change.path]: makeFolder(change.path, Date.now()) }));
  }
  reconcileTabs();
}

export async function closeWorkspace(): Promise<void> {
  generation += 1;
  // Leaving the notebook: no late notification may rescan into it (D02/D08).
  stopWatching();
  stopWarmingSearchText();
  await flushAll();
  await flushMeta();
  backend = null;
  setTabPeers(null);
  resetMeta({ ...defaultMeta });
  // Snapshot throttling is per notebook, so closing releases the table (D22).
  // 磁盘状态记账也随 resetWorkspaceTransients() 一起清（同一条 D22 规则）。
  resetWorkspaceTransients();
  libraryStore.set({ ...emptyState, ready: true });
}

/** Re-read the folder from disk (after an import, or when files changed outside). */
export async function rescanWorkspace(): Promise<void> {
  const target = backend;
  if (!target) return;
  const myGen = generation;
  // A broken state file is reported after the new state is published; a conflict
  // notice raised while flushing below must survive this rescan as well (D08).
  const errorBefore = libraryStore.get().error;
  // Everything that is still only in memory when the scan starts. `flushAll()`
  // writes it, but a scan that raced with a slow write can still read the older
  // bytes, so these ids are compared against the scan before publishing (D01/D08).
  const dirtyBefore = new Set(Object.keys(libraryStore.get().dirty));
  // 没存的字存不进历史的那几篇（`flushNote` 已经报过错）：留着编辑器里的字，其余照常刷新。
  const held = new Set<Id>();
  await flushNotes((write, id) => write.catch((error) => {
    if (!(error instanceof UnsavedHeldError)) throw error;
    held.add(id);
  }));
  if (myGen !== generation || target !== backend) return;
  const scanned = await scanTree(target);
  await refreshMeta(target);
  if (myGen !== generation || target !== backend) return;
  meta = { ...meta, expanded: getUi().expanded, lastOpened: getUi().activeId ?? meta.lastOpened };
  fileStates.seedFromScan(scanned);
  const keptDirty: Id[] = [];
  // 【磁盘赢】dirty 笔记在磁盘上出现了我们不知道的版本（内容溯源 + 时间戳双重确认）
  // 时：未保存的本地文本先进前像，然后采纳磁盘——不再走「保留本地」。
  const superseded: { id: Id; buffer: string }[] = [];
  const keepLocal = new Set<Id>();
  for (const id of new Set([...Object.keys(libraryStore.get().dirty), ...dirtyBefore])) {
    const disk = scanned.notes[id] ?? scanned.trash[id];
    // The file is gone (deleted or moved outside): a dirty key could never be
    // flushed again, so it is dropped like before.
    if (!disk) continue;
    const local = libraryStore.get().notes[id] ?? libraryStore.get().trash[id];
    // Disk is at least as new as memory: nothing to protect.
    if (!local || local.content === disk.content) continue;
    /*
     * ⚠️ **这个循环几乎从不真的进入**（`dirty` 与 `dirtyBefore` 在 `flushAll()` 之后就空了，
     * 而 `flushAll()` 就在本次重扫的开头）。真正干活的是上面的 `fileStates.seedFromScan()`
     * —— 那条路径决定「磁盘那一版算不算外部改动」，并据此更新**磁盘事实记录**。
     *
     * 保留它是因为语义上仍然正确（重扫期间新变脏的笔记要保本地），
     * 但**别把它当成主路径**：跨设备修复（丢内容那条 bug）的落点在 `seedFromScan`，
     * 有用例是通过 `fileStates.get(id)?.content` 断言那一条的（`library.externalChange.test.ts`）。
     *
     * 【跨设备修复】判据是「**内存后来被我们敲过吗**」，不依赖任何时间戳：
     *   `bufferSeq > seen.seq` → buffer 是我们自己后来敲的 → 内存赢，保留；
     *   否则（没记录 / 内存自那次对齐后没动过）→ 磁盘赢，采纳扫描结果。
     * 旧写法要求「磁盘 mtime 比我们记录的新」才认外部改动；跨设备 / 网盘 / `git clone`
     * 下 mtime 不可比（另一端写来的内容可能更旧）→ 判成「本地 win」→ 保留旧 buffer →
     * 下一次 `flushNote` 把远端新内容覆盖掉（文档 §5.4 第 5 条）。
     */
    const seen = fileStates.get(id);
    const localEditedSince = fileStates.bufferSeq(id) > (seen?.seq ?? 0);
    const isForeign = !seen || !localEditedSince;
    if (isForeign) {
      superseded.push({ id, buffer: local.content });
      continue;
    }
    // The scan read bytes older than what the user has typed: keep the local
    // text (and its title/tags) so a rescan never reverts an open editor, and
    // keep the key dirty so the next flush writes it.
    keepLocal.add(id);
  }
  for (const item of superseded) {
    if (await stashPreImage(item.id, item.buffer)) continue;
    if (myGen !== generation || target !== backend) return;
    // 扫描已经把磁盘那一版记成「我们知道的」，不去掉的话，下次保存会直接盖过去。
    fileStates.delete(item.id);
    keepLocal.add(item.id);
    if (!held.has(item.id)) reportError(new UnsavedHeldError(item.id), "写入笔记失败");
    held.add(item.id);
  }
  if (myGen !== generation || target !== backend) return;
  setState((prev) => {
    const notes = { ...scanned.notes };
    const trash = { ...scanned.trash };
    for (const path of meta.starred) if (notes[path]) notes[path] = { ...notes[path], starred: true };
    const dirty: Record<Id, true> = {};
    for (const id of new Set([...Object.keys(prev.dirty), ...dirtyBefore])) {
      const bucket = notes[id] ? notes : trash;
      const disk = bucket[id];
      // The file is gone (deleted or moved outside): a dirty key could never be
      // flushed again, so it is dropped like before.
      if (!disk) continue;
      const local = prev.notes[id] ?? prev.trash[id];
      // Disk is at least as new as memory: nothing to protect.
      if (!local || local.content === disk.content) continue;
      if (!keepLocal.has(id)) continue; // 已被磁盘版本取代（前像已留档），不保本地
      // The scan read bytes older than what the user has typed: keep the local
      // text (and its title/tags) so a rescan never reverts an open editor, and
      // keep the key dirty so the next flush writes it.
      bucket[id] = {
        ...disk,
        content: local.content,
        tags: local.tags,
        updatedAt: local.updatedAt,
        starred: disk.starred,
      };
      dirty[id] = true;
      keptDirty.push(id);
    }
    // 还留着没存的字时，同一句报错再报一次也算新的。
    const error = prev.error && (held.size > 0 || prev.error !== errorBefore) ? prev.error : null;
    return {
      ...prev,
      notes,
      folders: scanned.folders,
      trash,
      dirty,
      error,
      stats: { files: scanned.files, bytes: scanned.bytes },
    };
  });
  // A kept note whose write already finished has no timer left: arm one so the
  // "unsaved" marker clears by itself instead of staying forever.
  // 存不进历史的那几篇刚试过，等下次保存或重扫再试。
  for (const id of keptDirty) if (!writeTimers.has(id) && !held.has(id)) persistNoteSoon(id, 300);
  reconcileTabs();
  flushMetaWarning();
  // 重扫出来的全是新对象，搜索文本要重新备一份。
  warmSearchText(notesArray());
}

/* -------------------------------------------------------------------- writes */

function markClean(id: Id): void {
  dropStashOf(id);
  setState((prev) => {
    if (!prev.dirty[id]) return { ...prev, lastSavedAt: Date.now() };
    const dirty = { ...prev.dirty };
    delete dirty[id];
    return { ...prev, dirty, lastSavedAt: Date.now() };
  });
}

function markDirty(id: Id): void {
  setState((prev) => ({ ...prev, dirty: { ...prev.dirty, [id]: true } }));
}

/**
 * The first candidate path that neither memory nor the backend reports as taken.
 * `ignore` is the path the caller is moving away from: on a case-insensitive
 * disk `exists()` still answers true for its own case-variant (D07/D30).
 */
export async function resolveAvailablePath(
  target: FileSystemBackend,
  requested: string,
  taken: Set<string>,
  ignore?: Id,
): Promise<string> {
  const ignored = ignore?.toLowerCase();
  let candidate = requested;
  let guard = 0;
  while ((await target.exists(candidate)) && candidate.toLowerCase() !== ignored) {
    taken.add(candidate);
    candidate = uniquePath(requested, taken);
    guard += 1;
    if (guard > 500) break;
  }
  return candidate;
}

/**
 * 【磁盘赢】把即将被丢弃的未保存 buffer 存进历史（隐藏前像）：
 * 不在笔记本目录生成文件、不弹提示——但真丢了能从「历史版本」里捞回来。
 * 空内容没有可保留的，直接跳过。返回 `false` = 没存下，调用方不能丢掉这份 buffer。
 */
async function stashPreImage(id: Id, buffer: string): Promise<boolean> {
  if (buffer.trim() === "") return true;
  return writeSnapshot(id, buffer, "before-disk", { quiet: true });
}

/** 磁盘上有别处改过的一版，而没存的字存不进历史：编辑器和磁盘都不动，笔记留着「没保存」，下次保存再试。 */
class UnsavedHeldError extends Error {
  constructor(id: Id) {
    // 提示条只放得下二十来个字，标题放最后。
    super(`别处改过，没存的字又存不进历史，先留在编辑器里：「${titleOf(id)}」`);
  }
}

/**
 * 采纳磁盘版本进内存：正文/标题/标签按磁盘内容重算并清 dirty。
 * **不**调度自动改名——文件名跟随用户的编辑，不跟随外部改动。
 */
function adoptExternal(id: Id, content: string, stat: FileStamp): void {
  const state = libraryStore.get();
  const inTrash = Boolean(state.trash[id]);
  const previous = state.notes[id] ?? state.trash[id];
  if (previous) {
    const next = refresh(previous, content);
    next.updatedAt = stat.mtimeMs || Date.now();
    if (inTrash) setState((prev) => ({ ...prev, trash: { ...prev.trash, [id]: next } }));
    else patchNotes((notes) => ({ ...notes, [id]: next }));
  }
  // 采纳磁盘版 = 内存被换了一版：先记账 buffer 新序号，再让 adoptFromDisk 把它对齐成
  // 「磁盘事实 == 此刻内存」。顺序反了会让这条记录永远被判成「本地后来敲过」。
  fileStates.noteEdited(id);
  fileStates.adoptFromDisk(id, content, stat);
  markClean(id);
}

/**
 * I4：外部改动的唯一处置入口。
 *
 * - 磁盘 = buffer → 磁盘已是内存那版：刷新记录、清 dirty（`unchanged`）；
 * - 磁盘 = record.content（我们自己写的上一版）→ 我的赢，调用方照常覆盖（`mine-wins`）；
 * - 其余 = 真外部改动 → 按**处境**分两种语义（见 `src/sync/mode.ts` 的表）：
 *   - 没开同步：磁盘赢（D3）—— buffer 进前像，采纳磁盘，返回 `adopted`；
 *     前像存不下就抛 `UnsavedHeldError`，两边都不动；
 *   - **开着同步**，或那一版是另一个标签页写的：编辑器内容和磁盘都不动，返回 `collided`；
 *     调用方随后交给 `keepUnsavedBuffer`。
 *
 * `syncDeclined`：同步已经答过「这一篇不归我管」，直接按磁盘赢处理。
 */
async function reconcileExternalChange(
  id: Id,
  disk: { content: string; stat: FileStamp },
  record: FileRecord | undefined,
  bufferContent: string,
  syncDeclined: boolean,
): Promise<"adopted" | "unchanged" | "mine-wins" | "collided"> {
  const diskNorm = normalizeEol(disk.content);
  const bufferNorm = normalizeEol(bufferContent);
  if (diskNorm === bufferNorm) {
    // 两边内容已经一样了（可能是行尾形态不同）：不写盘，但要**重新对齐**记录，
    // 否则这条记录会一直停在旧序号上，下次重扫又把内存判成「本地后来敲过」。
    fileStates.noteEdited(id);
    fileStates.adoptFromDisk(id, disk.content, disk.stat);
    markClean(id);
    return "unchanged";
  }
  const recorded = record ? normalizeEol(record.content) : null;
  if (diskNorm === recorded) return "mine-wins";
  // 内存里就是我们记录的那一版 = 没有没落盘的字，磁盘的新版直接采纳，不算两版相撞。
  if (!syncDeclined && bufferNorm !== recorded && libraryStore.get().notes[id] && (unsavedEditKeeper() || tabPeers?.wrote(id))) return "collided";
  // 没有没落盘的字时，存不进历史也不丢东西。
  if (!(await stashPreImage(id, bufferContent)) && bufferNorm !== recorded) throw new UnsavedHeldError(id);
  adoptExternal(id, disk.content, disk.stat);
  return "adopted";
}

/** 有未落盘内容的笔记被外部改了：处理到有结论为止。 */
async function settleDirtyNote(target: FileSystemBackend, id: Id): Promise<void> {
  let syncDeclined = false;
  while (backend === target) {
    const buffer = (libraryStore.get().notes[id] ?? libraryStore.get().trash[id])?.content;
    const stat = await target.stat(id);
    if (buffer === undefined || stat === null) return;
    const content = await target.readText(id);
    if ((await reconcileExternalChange(id, { content, stat }, fileStates.get(id), buffer, syncDeclined)) !== "collided") return;
    const kept = await keepUnsavedBuffer(id);
    if (kept === "kept") return;
    syncDeclined = kept === "disk-wins";
  }
}

/** 正在处理的那几篇：等同步空下来的期间自动保存还会再来，合并成一次。 */
const keepingBuffers = new Map<Id, Promise<KeepOutcome>>();

/**
 * 把编辑器里还没落盘的内容保留下来。开着同步：记成冲突（做法见 `src/sync/unsavedEdit.ts`）。
 * 没开同步、那一版是另一个标签页写的：没有冲突面板可去，留下正在打字的这一版，那一版进历史并提示。
 *
 * - `kept`：编辑器那一版已经写进磁盘；
 * - `settled`：等同步空下来的期间局面变了（两边已经一样、另一次保存处理完了……），调用方要重新判；
 * - `disk-wins`：没开同步、或这一篇不归同步管，调用方按「磁盘赢」处理。
 *
 * ⚠️ **不能在占住这条路径时调**（`withPathExclusive`）：它要等正在跑的那一轮同步，
 * 而那一轮可能正排队等着写这条路径。
 */
function keepUnsavedBuffer(id: Id): Promise<KeepOutcome> {
  const running = keepingBuffers.get(id);
  if (running) return running;
  const keep = unsavedEditKeeper();
  const target = backend;
  if (!target || (!keep && !tabPeers?.wrote(id))) return Promise.resolve("disk-wins");
  const compare = async (): Promise<{ content: string; disk: string | null } | null> => {
    const disk = (await target.exists(id)) ? normalizeEol(await target.readText(id)) : null;
    if (backend !== target) return null;
    // 正文在读完磁盘**之后**再取：这期间可能又敲了字。
    const content = libraryStore.get().notes[id]?.content;
    if (content === undefined || content === disk) return null;
    const known = fileStates.get(id);
    const recorded = known ? normalizeEol(known.content) : null;
    // 任一边就是我们记录的那一版 = 只有一边动过，不是两版相撞。
    if (disk !== null && (disk === recorded || content === recorded)) return null;
    return { content, disk };
  };
  const writeKept = async (files: FileSystemBackend, content: string): Promise<boolean> => {
    // 上传对方那一版的途中笔记被改名 / 删掉了：写下去会让旧名字复活。
    if (backend !== target || !libraryStore.get().notes[id]) return false;
    await writeNoteFile(files, id, content);
    if (libraryStore.get().notes[id]?.content === content) markClean(id);
    return true;
  };
  const work = (
    keep
      ? keep({
          path: id,
          compare,
          write: (content) => withPathExclusive(target, [id], (files) => writeKept(files, content)),
          backup: async (content) => {
            if (content.trim() !== "") await writeSnapshot(id, content, "auto");
          },
        })
      : withPathExclusive(target, [id], async (files): Promise<KeepOutcome> => {
          const sides = await compare();
          if (sides === null) return "settled";
          if (sides.disk === null) {
            // 那边的删除 / 改名还没做完（历史、附件还在搬），不抢着写：留着没落盘的字，由平常的保存写回去。
            persistNoteSoon(id);
            notify(`另一个标签页移走了「${titleOf(id)}」，没存的字会写回来`, { duration: 6000 });
            return "kept";
          }
          // 那一版只剩磁盘上这一份：存不进历史就不能盖。
          if (sides.disk.trim() !== "" && !(await writeSnapshot(id, sides.disk, "conflict"))) {
            throw new Error("另一个标签页写的那一版没能存进历史，没有覆盖它");
          }
          if (!(await writeKept(files, sides.content))) return "settled";
          notify(`另一个标签页也改了「${titleOf(id)}」，那一版在历史版本里`, { duration: 6000 });
          return "kept";
        })
  ).finally(() => keepingBuffers.delete(id));
  keepingBuffers.set(id, work);
  return work;
}

/** 写一篇笔记的正文并记账。`files` 是占住这条路径之后拿到的那一份。 */
async function writeNoteFile(files: FileSystemBackend, id: Id, content: string): Promise<void> {
  // 必须在 writeText **之前**捕获「这次写的是哪个 buffer 版本」：写盘可能横跨用户的
  // 好几次击键，写完之后再取会把「写完那一版」错记成「用户后来敲的」。
  beginWrite(id);
  writingContents.set(id, content);
  try {
    await files.writeText(id, content);
    // 「真有字节落了盘」这个事实由 `writeObserver` 在 `writeText` 成功之后报告
    // （见 `src/fs/writeLog.ts`）——这里不再自己发通知，否则一次保存会触发两轮去抖。
    const after = await files.stat(id).catch(() => null);
    if (after) fileStates.commitWrite(id, content, after);
    else {
      fileStates.takeWriteSeq(id);
      fileStates.delete(id);
    }
  } finally {
    writingContents.delete(id);
  }
}

async function flushNote(id: Id): Promise<void> {
  const timer = writeTimers.get(id);
  if (timer) {
    clearTimeout(timer);
    writeTimers.delete(id);
  }
  // A brand-new note waits for its name preflight: writing before it settles is
  // exactly how an existing file used to get emptied (D03).
  const gate = createGuards.get(id);
  if (gate) await gate.catch(() => undefined);
  // 回收站里的笔记就地编辑：落盘路径相同（`.opennote/trash/…`），只是条目住在另一个桶。
  const note = libraryStore.get().notes[id] ?? libraryStore.get().trash[id];
  const target = backend;
  if (!note || !target) {
    await pendingWrites.get(id);
    return;
  }
  const prior = pendingWrites.get(id);
  let content = note.content;
  let syncDeclined = false;
  let kept = false;
  const saveOnce = (): Promise<"done" | "collided"> => withPathExclusive(target, [id], async (files) => {
    // 核对磁盘和写入占住同一条路径：同步要写这一篇时排在后面，不会夹在中间被这里盖掉。
    const record = fileStates.get(id);
    const current = await files.stat(id).catch(() => null);
    // 读盘的两个理由（I2：元数据只决定要不要读，判定看字节）：
    //   1. 没有记录 —— 缺账 = 先读再定，绝不静默覆盖（旧 trash/restore 缺口的病根）；
    //   2. stat 与记录不符 —— 磁盘可能被别人动过。
    if (!record || (current && (current.mtimeMs !== record.stat.mtimeMs || current.size !== record.stat.size))) {
      const onDisk = await files.readText(id).catch(() => null);
      if (onDisk !== null) {
        // buffer 取**最新**的内存正文：判定与留前像都不能用过期的快照。
        const latest = libraryStore.get().notes[id] ?? libraryStore.get().trash[id];
        const outcome = await reconcileExternalChange(
          id,
          { content: onDisk, stat: current ?? { size: onDisk.length, mtimeMs: Date.now() } },
          record,
          latest?.content ?? content,
          syncDeclined,
        );
        if (outcome === "collided") return "collided";
        // adopted：磁盘赢，buffer 已进前像、内存已是磁盘版本；
        // unchanged：磁盘本来就是内存那一版，无需写。两者都直接收工。
        // 只有 mine-wins（磁盘上还是我们自己写的上一版）才继续往下写。
        if (outcome !== "mine-wins") return "done";
      }
    }
    // 链上可能有更新的写入，或 buffer 已被「磁盘赢」采纳替换：只写**当前**内存那版。
    // 过期的捕获直接丢弃——否则旧快照会在采纳之后又把磁盘盖回去（D08 用例实测）。
    const latestNow = libraryStore.get().notes[id] ?? libraryStore.get().trash[id];
    if (!latestNow || latestNow.content !== content) return "done";
    await writeNoteFile(files, id, content);
    return "done";
  });
  const write = (prior?.catch(() => undefined) ?? Promise.resolve()).then(async () => {
    while ((await saveOnce()) === "collided") {
      // 路径已经放开了才能等同步（见 `keepUnsavedBuffer`）。
      const outcome = await keepUnsavedBuffer(id);
      kept = outcome === "kept";
      if (kept || backend !== target) return;
      content = libraryStore.get().notes[id]?.content ?? content;
      syncDeclined = outcome === "disk-wins";
    }
  });
  pendingWrites.set(id, write);
  try {
    await write;
    // `kept` 时写下去的可能是等待期间更新的那一版，脏标记由那一步自己清。
    if (!kept && backend === target && (libraryStore.get().notes[id] ?? libraryStore.get().trash[id])?.content === content) markClean(id);
  } catch (error) {
    reportError(error, "写入笔记失败");
    throw error;
  } finally {
    if (pendingWrites.get(id) === write) pendingWrites.delete(id);
  }
}

function autoSaveDelayMs(): number {
  const raw = Math.round(getUi().autoSaveDelay);
  return Number.isFinite(raw) ? Math.min(5000, Math.max(300, raw)) : 1000;
}

function persistNoteSoon(id: Id, delay = autoSaveDelayMs()): void {
  // 只有 afterDelay 按停笔延时落盘；onFocusChange / onWindowChange 等各自的焦点
  // 事件（内容保持 dirty，关窗握手 D11 仍会兜底），重扫/搬键的保底写也不排。
  if (getUi().autoSave !== "afterDelay") return;
  const existing = writeTimers.get(id);
  if (existing) clearTimeout(existing);
  writeTimers.set(id, setTimeout(() => { void flushNote(id).catch(() => undefined); }, delay));
}

/**
 * 这一篇还有没落盘的改动就立刻写下去（没有就什么都不做）；写不下去就抛。
 *
 * 冲突裁决前要先走一遍：用户眼里「我的版本」是编辑器里那一份，不是盘上的旧稿。
 */
export async function flushUnsaved(id: Id): Promise<void> {
  if (!libraryStore.get().dirty[id] && !writeTimers.has(id) && !pendingWrites.has(id)) return;
  await flushNote(id);
}

export async function flushAll(): Promise<void> {
  await flushNotes((write) => write);
}

/** `settle` 决定一篇写不下去时怎么办：原样抛出，或者咽下自己能处理的那种。 */
async function flushNotes(settle: (write: Promise<void>, id: Id) => Promise<void>): Promise<void> {
  if (createGuards.size) await Promise.allSettled([...createGuards.values()]);
  const ids = new Set([...writeTimers.keys(), ...Object.keys(libraryStore.get().dirty)]);
  await Promise.all([...ids].map((id) => settle(flushNote(id), id)));
  await Promise.all([...pendingWrites].map(([id, write]) => settle(write, id)));
  // History counts as "written": a snapshot that is still on its way must not be
  // left behind by a close, and a rename must not move the directory it writes into (D22).
  if (pendingSnapshots.size) await Promise.allSettled([...pendingSnapshots.values()]);
  /*
   * 这里**不再**自己发「本地落盘了」通知：真正的落盘点（`target.writeText(id, …)`）
   * 已经在 `flushNote` 里，而它经由「写完就报告」的后端自动广播出去了
   * （`src/fs/writeObserver.ts`）。在这里补一次会让一次保存排两次去抖。
   */
}

function scheduleMeta(delay = 700): void {
  if (metaTimer) clearTimeout(metaTimer);
  metaTimer = setTimeout(() => { void flushMeta(); }, delay);
}

/**
 * D10: 元数据（`.opennote/state.json`）落盘。
 *
 * 三种后端的 `writeText` 本身就已经是「先写临时文件、再覆盖目标」：
 * node 走主进程的 tmp+rename，fsa/opfs 走 `writeFileSafely`。所以一次 `writeText`
 * 就等价于过去 tmp + move 的加固，而且**没有**「目标已删掉、新内容还没就位」的窗口。
 *
 * 这里曾经写成「写 tmp → move(tmp, state.json)，失败再 remove + move」：所有后端的
 * `move` 都不覆盖已存在的目标（见 FileSystemBackend.move 契约），于是第二次起的那次
 * move 是**注定失败**的。渲染层 catch 得住，但 Electron 会为每个被拒绝的
 * `ipcMain.handle` 打印一条错误 —— 每次元数据落盘都在控制台刷一条
 * `Error occurred in handler for 'opennote:fs:move': 目标路径已存在：.opennote/state.json`，
 * 真正的故障被淹没。别再拿一次注定失败的调用当探测手段。
 */
async function writeStateFile(target: FileSystemBackend, contents: string): Promise<void> {
  await target.writeText(STATE_FILE, contents);
  // 清掉旧方案（tmp + move）可能在磁盘上留下的临时文件；缺失时静默忽略。
  await target.remove(`${STATE_FILE}.tmp`).catch(() => undefined);
}

/** 把这个标签页改过的几处写进状态文件；没有改动就不写。 */
export async function flushMeta(): Promise<void> {
  if (metaTimer) {
    clearTimeout(metaTimer);
    metaTimer = null;
  }
  const target = backend;
  if (!target) return;
  try {
    await withPathExclusive(target, [STATE_FILE], async (files) => {
      const { raw, meta: onDisk } = await readStateFile(files);
      if (backend !== target) return;
      const mine = meta;
      const unsaved = readUnsavedMeta(currentWorkspace()!.id);
      const next = mergeMeta(metaBase, mine, applyUnsavedMeta(onDisk ?? mine, unsaved));
      const contents = `${JSON.stringify(next, null, 2)}\n`;
      if (contents !== raw) await writeStateFile(files, contents);
      dropUnsavedMeta(unsaved);
      if (backend !== target) return;
      metaBase = { ...mine, starred: next.starred, canvasViewport: next.canvasViewport };
      adoptSharedMeta(next, mine);
    });
  } catch (error) {
    reportError(error, "写入笔记本元数据失败");
  }
  flushMetaWarning();
}

/** Notes first, metadata second, never a floating rejection (D11). */
export async function flushForClose(): Promise<void> {
  try {
    await flushAll();
  } catch (error) {
    console.warn("[opennote] 关闭前仍有笔记没有写入磁盘", error);
  }
  try {
    await flushMeta();
  } catch (error) {
    console.warn("[opennote] 关闭前元数据写入失败", error);
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", (event) => {
    // 暂存不下的，让浏览器问一句再走；留下来的话，下面这次保存就能做完。
    if (!stashUnsavedNotes()) event.preventDefault();
    void flushForClose();
  });
  // 上面那次写盘是异步的，刷新、关页面时多半做不完：没落盘的同步暂存一份，下次打开再补上。
  // 正文在 `beforeunload` 里已经存过一次，这里再存是因为有的浏览器（iOS）不发那个事件。
  let stashedMeta: UnsavedMeta[] = [];
  window.addEventListener("pagehide", () => {
    stashUnsavedNotes();
    if (backend) stashedMeta = stashUnsavedMeta(currentWorkspace()!.id, metaBase, meta);
  });
  // 按「后退」原样回到这一页：改动还在内存里，暂存的那份作废，免得盖掉之后再改的。
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    dropUnsavedMeta(stashedMeta);
    stashedMeta = [];
    for (const id of stashKeys.keys()) dropStashOf(id);
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void flushForClose();
  });
}

/* --------------------------------------------------------------------- notes */

export function createNote(options: { folderId?: Id | null; content?: string; title?: string | null; open?: boolean } = {}): Note {
  const target = backend;
  const folderId = options.folderId ?? null;
  const title = options.title ?? "无标题";
  const fileName = `${sanitizeName(title, "无标题")}.md`;
  const taken = new Set(Object.keys(libraryStore.get().notes));
  const path = target ? uniquePath(joinPath(folderId ?? "", fileName), taken) : fileName;
  const content = options.content ?? "";
  const note = makeNote(path, content, Date.now());
  patchNotes((notes) => ({ ...notes, [note.id]: note }));
  markDirty(note.id);
  if (folderId) expandFolder(folderId);
  if (options.open !== false) openNote(note.id);
  if (target) preflightCreateNote(target, note.id);
  else void flushNote(note.id).catch(() => undefined);
  return note;
}

/**
 * Names are reserved in memory first and then re-checked against the disk. A
 * file that appeared after the last scan (external editor, sync client, git)
 * must never be emptied by a new note that happens to share its name (D03/D30).
 */
function preflightCreateNote(target: FileSystemBackend, id: Id): void {
  const taken = new Set(Object.keys(libraryStore.get().notes));
  let settle!: () => void;
  const gate = new Promise<void>((resolve) => { settle = resolve; });
  createGuards.set(id, gate);
  void (async () => {
    let free = id;
    try {
      if (backend === target) {
        free = await resolveAvailablePath(target, id, taken);
        if (free !== id) remapIds(id, free);
      }
    } catch (error) {
      reportError(error, "新建笔记失败");
    } finally {
      // Release the gate before the write, otherwise flushNote() would await itself.
      createGuards.delete(id);
      settle();
    }
    if (backend === target) await flushNote(free).catch(() => undefined);
  })();
}

/* ------------------------------------------------------------------ canvas */

/** 新建画布的默认文件名（占位语义与 `无标题.md` 同类，但不进占位名自动改名集）。 */
const CANVAS_PLACEHOLDER = "未命名画布";

/**
 * 新建一篇画布 —— `createCanvas` 的全量内参版本，`duplicateNote` 复制画布时也走这里。
 * 链路与 `createNote` **逐句同构**：内存先占名 → preflight 对磁盘复核让位 → 防抖落盘，
 * 差别只有扩展名（`.canvas`）与初始内容（`serializeCanvas(空文档)`）。
 */
function createCanvasNote(options: { folderId?: Id | null; content?: string; title?: string; open?: boolean } = {}): Note {
  return createFileNote(".canvas", CANVAS_PLACEHOLDER, {
    ...options,
    content: options.content ?? serializeCanvas({ nodes: [], edges: [] }),
  });
}

/**
 * 「非 Markdown 的一篇」的新建链路（画布、HTML 页面副本）：差别只在扩展名与初始内容，
 * 占名 → preflight → 防抖落盘与 `createNote` 逐句同构。
 */
function createFileNote(
  ext: string,
  placeholder: string,
  options: { folderId?: Id | null; content: string; title?: string; open?: boolean },
): Note {
  const target = backend;
  const folderId = options.folderId ?? null;
  const title = options.title ?? placeholder;
  const fileName = `${sanitizeName(title, placeholder)}${ext}`;
  const taken = new Set(Object.keys(libraryStore.get().notes));
  const path = target ? uniquePath(joinPath(folderId ?? "", fileName), taken) : fileName;
  const content = options.content;
  const note = makeNote(path, content, Date.now());
  patchNotes((notes) => ({ ...notes, [note.id]: note }));
  markDirty(note.id);
  if (folderId) expandFolder(folderId);
  if (options.open !== false) openNote(note.id);
  if (target) preflightCreateNote(target, note.id);
  else void flushNote(note.id).catch(() => undefined);
  return note;
}

/**
 * 新建一篇空画布（契约导出，视图层 B 端消费）：
 * `未命名画布.canvas`（`resolveAvailablePath` 防重名：未命名画布 2、3…）、
 * 内容为 `serializeCanvas(空文档)`，默认打开并激活标签。
 */
export function createCanvas(options: { folderId?: Id | null } = {}): Note {
  return createCanvasNote(options);
}

/**
 * 反向定位：哪些画布的哪些文件卡片引用了 `noteId`（契约导出）。
 * 纯逻辑在 `../canvas/refs`（`findCanvasRefs`），这里只负责把当前工作区里
 * 所有 `kind=canvas` 的笔记喂进去；回收站里的画布不参与（它们自己就是被弃置的）。
 */
export function canvasesReferencing(noteId: string): { canvasId: string; nodeId: string }[] {
  const canvases = Object.values(libraryStore.get().notes)
    .filter((note) => noteKind(note) === "canvas")
    .map((note) => ({ id: note.id, content: note.content }));
  return findCanvasRefs(noteId, canvases);
}

/**
 * 笔记/目录落盘移动成功后，让所有画布里的文件卡片引用跟着改写（`file` 卡片
 * 指向的是**路径**，路径变了引用不跟着变就是裂链）。
 *
 * - 比较在 `normalizeFileRef` 规范化之后做（反斜杠 / `./` 前缀的引用同样命中）；
 * - `prefix: true` 只用于**移动目录**（目录下的所有笔记路径整体换前缀）；
 * - 改写走既有防抖写链路（`updateNoteContent` → refresh → markDirty →
 *   `persistNoteSoon`），不自建第二条写通道；
 * - 致命解析失败的画布（`error.ref` 缺省 = JSON 语法错/根不是对象）跳过不动并
 *   `console.warn` —— 宁可留着一条失效引用，也不把别人写坏的文件再写一遍。
 * - 目标笔记进回收站**不跟随**（`trashNote` 不调用本函数）：失效态由视图层判断，
 *   恢复时（`restoreNote`）才把引用落到最终路径。
 */
function rewriteCanvasRefs(from: Id, to: Id, options: { prefix?: boolean } = {}): void {
  if (from === to) return;
  for (const canvas of Object.values(libraryStore.get().notes)) {
    if (noteKind(canvas) !== "canvas") continue;
    const { doc, errors } = parseCanvas(canvas.content);
    if (errors.some((error) => error.ref === undefined)) {
      console.warn("[opennote] 画布解析失败，引用未跟随改写", canvas.id);
      continue;
    }
    const rewrite = rewriteFileRefs(doc, from, to, options);
    if (!rewrite.changed) continue;
    updateNoteContent(canvas.id, serializeCanvas(rewrite.doc));
  }
}

/** 读一张画布持久化的视口；没有（或被净化丢弃）返回 `null`。 */
export function getCanvasViewport(id: string): CanvasViewport | null {
  const viewport = meta.canvasViewport?.[id];
  return viewport ? { ...viewport } : null;
}

/**
 * 记一张画布的视口（契约导出）。非法输入（NaN / zoom≤0）静默忽略 ——
 * 视口是缓存性质的状态，坏一次不值得弹错误打断用户。
 */
export function setCanvasViewport(id: string, viewport: { x: number; y: number; zoom: number }): void {
  const clean: CanvasViewport = { x: Number(viewport.x), y: Number(viewport.y), zoom: Number(viewport.zoom) };
  if (![clean.x, clean.y, clean.zoom].every((value) => Number.isFinite(value)) || clean.zoom <= 0) return;
  meta = { ...meta, canvasViewport: { ...(meta.canvasViewport ?? {}), [id]: clean } };
  scheduleMeta();
}

function replaceExpandedId(oldId: Id, newId: Id): void {
  const ui = getUi();
  if (!ui.expanded.includes(oldId)) return;
  patchUi({ expanded: [...new Set(ui.expanded.map((id) => (id === oldId ? newId : id)))] });
}

/* --------------------------------------- 占位名笔记的自动改名：判定、调度、执行体 */

/** 判定自动改名要看的**全部**输入，由 `autoRenameContext()` 现取 —— 纯函数便于逐条写单测。 */
export interface AutoRenameContext {
  /** 笔记当前路径（= 磁盘文件名）。 */
  id: Id;
  /** `stripExtension(baseName(id))`。 */
  stem: string;
  /** 当前文件名是不是占位名（`isPlaceholderName(stem)`）。 */
  placeholderName: boolean;
  /** 正文（已 `normalizeEol`）。 */
  content: string;
  /** 是否在回收站里。 */
  trashed: boolean;
  /** 创建时间（毫秒）。 */
  createdAt: number;
  /** 当前时刻。 */
  now: number;
  /** 输入法是否正在合成。 */
  composing: boolean;
  /** 新建 preflight 还没落定（`createGuards`）。 */
  creating: boolean;
  /** 只读锁（`ui.lockedNotes`）。 */
  locked: boolean;
  /** 同一篇笔记上一次自动改名的时间戳。 */
  lastAutoRenameAt: number | null;
  /** 用户显式重命名的时间戳（本会话）。 */
  explicitRenamedAt: number | null;
  /** 正在改名途中。 */
  inFlight: boolean;
  /** 设置里的总开关（`ui.autoTitleFromPlaceholder`，默认开、可关）。 */
  autoTitleFromPlaceholder: boolean;
  /**
   * 笔记种类（可选，缺省视为 note）：画布没有「正文标题 → 文件名」语义，
   * 永不参与占位名自动改名。可选是为了不破坏既有测试对上下文对象的完整构造。
   */
  kind?: NoteKind;
}

/**
 * 「这篇笔记现在能不能自动改名」—— 收窄后**唯一**的入口判定，纯函数，逐条可测。
 *
 * 返回 `null` = 可以改；返回字符串 = 不能改的**原因**（写进 `AutoRenameOutcome`，
 * 排查时不用猜是哪一条拦的）。
 */
export function shouldAutoRename(ctx: AutoRenameContext): string | null {
  // 条件 -1：设置里的总开关（设置 · 文件 → 「写完标题自动改名」，默认开）。
  // 关掉之后**所有**占位名笔记一律不动 —— 这是用户能自己收回这个功能的那条路。
  if (!ctx.autoTitleFromPlaceholder) return "设置里已关闭自动改名";
  // 条件 -2：画布没有「正文标题 → 文件名」语义（title 就是文件名 stem），自动改名
  // 对它无意义。稳定原因（不在瞬态表里）⇒ scheduleAutoRename 的预检直接放弃，不排定时器。
  if ((ctx.kind ?? "note") === "canvas") return "画布不参与自动改名";
  // HTML 页面同理：标题就是文件名，而且应用内根本不会改它的正文。
  if (ctx.kind === "html") return "HTML 页面不参与自动改名";
  // 条件 0 ★ 只有**当前文件名是占位名**的笔记才在候选集里，其余笔记一律不动。
  // 自动改过一次、或用户手动改过名，名字就不再是占位名 ⇒ 之后文件名固定，不再跟随。
  if (!ctx.placeholderName) return "非占位名笔记";
  // 条件 1：回收站里的名字是「还原后的名字」，不该被应用改。
  if (ctx.trashed) return "在回收站里";
  // 条件 3/4：正文里必须有**真正的标题行**（H1–H6），且绝不是「正文首行」兜底。
  const title = derivePlaceholderTitle(ctx.content);
  if (!title) return "正文里没有真标题行";
  // 条件 5/6：净化后与当前文件名逐字相同 = 空操作（只差大小写走 `moveCaseOnly`，不算相同）。
  const clean = sanitizeName(title, "无标题");
  if (!clean || clean === "无标题") return "标题全是非法字符";
  if (`${clean}${extName(ctx.id) || ".md"}` === ctx.id) return "与当前文件名相同（空操作）";
  // 条件 7：刚新建的笔记正文还空着/还在变，先让它安静下来。
  if (ctx.now - ctx.createdAt <= NEW_NOTE_QUIET_MS) return "新建笔记静默期（10 秒）";
  // 条件 8 ★ 用户刚点了「重命名」：别让旧标题立刻把名字顶回去（30 秒静默期）。
  //   （只在用户把名字改成另一个占位名时才会走到这里，比如改回「无标题」。）
  const renamedAt = ctx.explicitRenamedAt ?? 0;
  if (renamedAt && ctx.now - renamedAt < EXPLICIT_RENAME_QUIET_MS) return "刚显式重命名过（30 秒静默期）";
  // 条件 10：`createGuards` 的 gate 不参与 `remapIds`，改名会让写入闸门指错 id。
  if (ctx.creating) return "新建 preflight 还没落定";
  // 条件 11：只读笔记不该被应用改文件。
  if (ctx.locked) return "只读锁";
  // 条件 12 ★ 旧布局 `<旧文件名>.assets/`：改名不会搬那个目录 ⇒ 图立刻全裂。
  //   这里只跳过、不弹提示：附件迁移是一次性 CLI（`scripts/migrate-assets.mjs`），跑完就不再命中。
  if (hasLegacyAssetRef(ctx.content, ctx.stem)) return "正文里有按旧文件名写死的附件引用";
  // 条件 13：文件监听 500ms + 重扫会反复触发，同一篇笔记两次改名之间要隔开。
  if (ctx.lastAutoRenameAt && ctx.now - ctx.lastAutoRenameAt < AUTO_RENAME_MIN_INTERVAL) return "距上次自动改名不足 30 秒";
  // 条件 14：改名途中不再排第二个（改完由 `remapIds` 按新路径重挂）。
  if (ctx.inFlight) return "正在改名途中";
  // 条件（§2.4）：中文输入法合成期间用户可能停顿数秒，不许在这期间搬文件。
  //   【真机教训 2026-10-09】曾经还有一条「光标还在标题那一行就不改名」——已删除。
  //   自然流程（新建 → 打标题 → 停笔）里光标**必然**停在标题行，这条判据等于让功能
  //   在它的主场景里永不触发；「用户还在编辑」由 5 秒防抖保证，不需要光标位置。
  if (ctx.composing) return "输入法合成中";
  return null;
}

/** 正文里有没有按旧文件名写死的附件引用（旧布局 `<旧名>.assets/…`，改名即裂图）。 */
export function hasLegacyAssetRef(content: string, stem: string): boolean {
  if (!stem) return false;
  const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // 允许前面是空白、引号、括号、`./`、`../` 或路径分隔符 —— 真实正文里这几种写法都出现过
  // （`![image.png](./无标题.assets/image.png)`、`](无标题.assets/x.png)`）。
  // 前面的边界必须存在，否则 `A无标题.assets/` 也会被算成命中（那不是这篇笔记的附件目录）。
  return new RegExp(`(^|[\\s("'<]|/|\\.\\./)\\.?${escaped}\\.assets/`).test(content);
}

/** 从当前状态现取判定输入 —— 定时器回调里**必须**现取，绝不闭包捕获 `Note` 对象。 */
function autoRenameContext(id: Id, now = Date.now()): AutoRenameContext | null {
  const state = libraryStore.get();
  const note = state.notes[id];
  const trashed = Boolean(state.trash[id]);
  const subject = note ?? state.trash[id];
  if (!subject) return null;
  return {
    id,
    stem: stripExtension(baseName(id)),
    placeholderName: isPlaceholderName(stripExtension(baseName(id))),
    kind: noteKind(subject),
    content: subject.content,
    trashed,
    createdAt: subject.createdAt,
    now,
    composing: editorComposing.get(id) === true,
    creating: createGuards.has(id),
    locked: getUi().lockedNotes.includes(id),
    lastAutoRenameAt: lastAutoRenameAt.get(id) ?? null,
    explicitRenamedAt: explicitRenamedAt.get(id) ?? null,
    inFlight: autoRenameInFlight.has(id),
    // 兜底成「开」：`data/ui.ts` 的 `load()` 已经用 `{ ...DEFAULT_UI, ...parsed }` 覆盖了
    // 「旧 localStorage 缺键」，这里再兜一次手改 localStorage 塞进来的非布尔值 ——
    // 失败方向选「功能可用」，而不是「静默失效」。
    autoTitleFromPlaceholder: getUi().autoTitleFromPlaceholder !== false,
  };
}

/**
 * 界面下推输入法合成状态（§2.4 的 IME 保护）。
 *
 * 合成结束时（`composing=false`）**顺手重排一次**：定时器可能在合成期间到点、被瞬态
 * 重试兜着，合成一结束就该按正常 5 秒窗口重新计时 —— 否则用户得再敲一个字才触发改名
 * （真机教训 2026-10-09：合成结束是停笔的自然终点，不能要求用户「再改一次内容」）。
 */
export function setEditorComposing(id: Id | null, composing: boolean): void {
  if (!id) return;
  if (composing) editorComposing.set(id, true);
  else {
    editorComposing.delete(id);
    scheduleAutoRename(id);
  }
}

/** 内容变化时排定时器：**每次变化都重排**（连续打字永远不会触发改名）。 */
function scheduleAutoRename(id: Id): void {
  const existing = autoRenameTimers.get(id);
  if (existing) {
    clearTimeout(existing);
    autoRenameTimers.delete(id);
  }
  // 内容一变，重试计数就作废：这是全新的一轮观察。
  autoRenameRetries.delete(id);
  // 预检只拦**稳定**失败（非占位 / 有 override / 无真标题 / 旧附件引用 / 只读锁 / 总开关关）。
  // **瞬态**失败（合成中 / 新建静默期 / preflight / 改名途中 / 30 秒窗口）必须照排定时器：
  // 这些条件在打字过程里必然成立，如果在这里就放弃，停笔后没有任何新触发点，功能永不触发。
  // 到点时 `autoRenameFromPlaceholder()` 会拿最新状态再判一遍，瞬态未消就短重试。
  const ctx = autoRenameContext(id);
  const reason = ctx ? shouldAutoRename(ctx) : "笔记不存在";
  if (reason !== null && !AUTO_RENAME_TRANSIENT_REASONS.has(reason)) return;
  armAutoRename(id, autoRenameDelay);
}

/** 挂一个到点开火的定时器（schedule 与瞬态重试共用同一条开火路径）。 */
function armAutoRename(id: Id, delay: number): void {
  autoRenameTimers.set(
    id,
    setTimeout(() => {
      autoRenameTimers.delete(id);
      void fireAutoRename(id);
    }, delay),
  );
}

/** 定时器到点：改一次名；被瞬态条件拦下就按短窗口重试（有上限），稳定失败才放弃。 */
async function fireAutoRename(id: Id): Promise<void> {
  const outcome = await autoRenameFromPlaceholder(id);
  if (outcome.status !== "skipped" || !outcome.reason || !AUTO_RENAME_TRANSIENT_REASONS.has(outcome.reason)) {
    autoRenameRetries.delete(id);
    return;
  }
  const tries = (autoRenameRetries.get(id) ?? 0) + 1;
  if (tries > AUTO_RENAME_MAX_RETRIES) {
    autoRenameRetries.delete(id);
    return;
  }
  autoRenameRetries.set(id, tries);
  armAutoRename(id, AUTO_RENAME_RETRY_MS);
}

/** 取消一篇笔记待执行的自动改名（重命名 / 删除 / 移动 / 离开笔记本时都要清）。 */
function cancelAutoRename(id: Id): void {
  const timer = autoRenameTimers.get(id);
  if (timer) clearTimeout(timer);
  autoRenameTimers.delete(id);
}

/**
 * 改名/移动之后，把这一份自动改名状态搬到新 id 上。
 *
 * 关键一条是**定时器按新路径重挂**：`remapIds()` 会改 `ui.tabs` / `ui.activeId`，
 * 而旧定时器的回调闭包里是旧 id —— 不重挂的话，5 秒后它会去改一个已经不存在（或已被
 * 别人占用）的路径。这里只搬键 + 重挂，不重新判定条件（到点时会拿最新状态再判一遍）。
 */
function moveAutoRenameState(oldId: Id, newId: Id, replace: (id: Id) => Id): void {
  const timer = autoRenameTimers.get(oldId);
  const wasInFlight = autoRenameInFlight.has(oldId);
  if (timer) {
    clearTimeout(timer);
    autoRenameTimers.delete(oldId);
  }
  remapKeyed(explicitRenamedAt, replace);
  remapKeyed(lastAutoRenameAt, replace);
  remapKeyed(editorComposing, replace);
  if (autoRenameInFlight.has(oldId)) {
    autoRenameInFlight.delete(oldId);
    autoRenameInFlight.add(newId);
  }
  // 只有「改名期间又被敲字」那一拍才有待执行的定时器需要重挂：那时 `remapIds` 会把
  // 它从旧 id 搬到新 id，5 秒后按新路径再判一次（内容可能又变了）。
  //
  // 注意**不要**无条件重挂：定时器一旦已经开火，`autoRenameFromPlaceholder()` 里
  // `cancelAutoRename(id)` 早就清过它了，这时再挂一个是多余的一拍 —— 它到点后会撞上
  // 「距上次自动改名不足 30 秒」而空跑，却把那 30 秒静默期白白续上一轮。
  if (timer || wasInFlight) {
    armAutoRename(newId, autoRenameDelay);
  }
}

/**
 * 文件真的没了：把它那一份自动改名状态一起清账
 * （删文件夹 / 彻底删除 / 清空回收站，与 `dropCanvasViewport` 同款谓词）。
 */
function dropAutoRenameState(within: (path: Id) => boolean): void {
  for (const [id, timer] of [...autoRenameTimers]) {
    if (!within(id)) continue;
    clearTimeout(timer);
    autoRenameTimers.delete(id);
  }
  for (const map of [explicitRenamedAt, lastAutoRenameAt, editorComposing]) {
    for (const id of [...map.keys()]) if (within(id)) map.delete(id);
  }
  for (const id of [...autoRenameInFlight]) if (within(id)) autoRenameInFlight.delete(id);
}

/**
 * 占位名笔记的自动改名执行体（§2.6）：搬文件的顺序与 `renameNote()` 相同，差别在于
 * 不打「显式重命名」时间戳、结果记进 `autoRenameOutcomes`。显示名跟着文件名走
 * （`remapIds` 按新路径重算 `title`），改完名字不再是占位名，之后不再自动改。
 */
export async function autoRenameFromPlaceholder(id: Id): Promise<AutoRenameOutcome> {
  const target = backend;
  const note = libraryStore.get().notes[id];
  const now = Date.now();
  const block = (reason: string): AutoRenameOutcome => {
    const outcome: AutoRenameOutcome = { at: now, from: id, to: null, status: "skipped", reason };
    autoRenameOutcomes.push(outcome);
    return outcome;
  };
  if (!target || !note) return block("没有打开的笔记本 / 笔记不存在");
  if (autoRenameInFlight.has(id)) return block("正在改名途中");

  const reason = shouldAutoRename(autoRenameContext(id, now)!);
  if (reason) return block(reason);

  const title = derivePlaceholderTitle(note.content)!;
  const clean = sanitizeName(title, "无标题");
  const requested = joinPath(parentPath(id), `${clean}${extName(id) || ".md"}`);
  if (requested === id) return block("与当前文件名相同（空操作）");

  const caseOnly = requested.toLowerCase() === id.toLowerCase();
  const taken = new Set(Object.keys(libraryStore.get().notes));
  taken.delete(id);
  autoRenameInFlight.add(id);
  cancelAutoRename(id);
  try {
    // 复用 `renameNote()` 的顺序：先 flush（否则 450ms 那个指向旧路径的定时器会把新内容
    // 写进一个已经不存在/已被别人占用的路径），再探测落点，再搬。
    await flushNote(id);
    const nextPath = caseOnly ? requested : await resolveAvailablePath(target, requested, taken, id);
    if (caseOnly) await moveCaseOnly(target, id, nextPath);
    else await target.move(id, nextPath);
    // ★ 必须在 `remapIds` **之前**摘掉「在途」标记：`moveAutoRenameState` 靠它判断
    //   「改名途中又被敲字、有一个待执行的定时器要按新路径重挂」。不摘的话，它会以为
    //   旧 id 上还挂着一个定时器，于是在新 id 上重挂一个 —— 那一拍到点后撞上
    //   「正在改名途中」，白跑一轮还把 30 秒节流重新计时。
    autoRenameInFlight.delete(id);
    // `remapIds` 会把改名期间敲进来的正文、dirty、writeTimers、ui.tabs/activeId 一起搬到新 id。
    remapIds(id, nextPath);
    await moveHistory(target, id, nextPath);
    // 引用跟随（与 renameNote 同一条纪律：自动改名也是改路径，画布引用不能指空）。
    rewriteCanvasRefs(id, nextPath);
    lastAutoRenameAt.delete(id);
    lastAutoRenameAt.set(nextPath, Date.now());
    explicitRenamedAt.delete(id);
    const outcome: AutoRenameOutcome = { at: now, from: id, to: nextPath, status: "renamed", reason: clean };
    autoRenameOutcomes.push(outcome);
    return outcome;
  } catch (error) {
    reportError(error, "自动改名失败");
    const outcome: AutoRenameOutcome = {
      at: now,
      from: id,
      to: null,
      status: "skipped",
      reason: error instanceof Error ? error.message : String(error),
    };
    autoRenameOutcomes.push(outcome);
    return outcome;
  } finally {
    // 正常路径上这一句是空操作（成功分支已经在 `remapIds` 之前摘过标记）；失败时它保证
    // 「在途」标记不会把这篇笔记的自动改名永久卡住。
    autoRenameInFlight.delete(id);
  }
}

/* 测试缝：把停笔窗口改短（真实计时器下 5 秒太慢），用完由 `resetWorkspaceTransients()` 复位。 */
export function setAutoRenameDelayForTests(ms: number): void {
  autoRenameDelay = ms;
}

/**
 * 测试缝：清掉 30 秒节流与「刚显式重命名过」的静默期读数。
 *
 * 为什么必须有这条缝：这两张表的**语义就是「等 30 秒」**，而 30 秒的真实时间不可能塞进
 * 单测。要验证「第二次改标题文件名还会跟随」这条核心判据，就必须能把时间快进过去 ——
 * 与其把窗口改成可注入的假时钟（库里的 450ms/700ms/200ms 定时器会跟它打结），
 * 不如让测试显式声明「这 30 秒已经过去了」。
 */
export function resetAutoRenameHistoryForTests(id?: Id): void {
  if (id === undefined) {
    explicitRenamedAt.clear();
    lastAutoRenameAt.clear();
    return;
  }
  explicitRenamedAt.delete(id);
  lastAutoRenameAt.delete(id);
}

/** 本会话自动改名的读数（只读副本，测试与排查用）。 */
export function autoRenameOutcomeLog(): readonly AutoRenameOutcome[] {
  return autoRenameOutcomes;
}

/** 有没有待执行的自动改名定时器（测试用来证明「5 秒内再敲字 = 重排，不是并发两个改名」）。 */
export function hasPendingAutoRename(id: Id): boolean {
  return autoRenameTimers.has(id);
}

export function updateNoteContent(id: Id, content: string, options: { immediate?: boolean } = {}): void {
  const state = libraryStore.get();
  // 回收站里的笔记就地编辑：内容写回**它自己的桶**（文件仍在 `.opennote/trash/…`），
  // 恢复时照旧只是把文件搬回去 —— 编辑不会因为「在回收站里」而丢。
  const inTrash = Boolean(state.trash[id]);
  const previous = state.notes[id] ?? state.trash[id];
  // HTML 页面应用内只读：任何编辑入口（快照恢复、未来的批量替换…）走到这里一律拒收。
  // 磁盘上的外部改动不经过本函数（重扫 / 外部变更走 refresh），照常读进来。
  if (previous && isReadOnlyKind(previous)) return;
  // 画布正文不做行尾归一化（磁盘原文镜像），早退比较也要用同一口径，
  // 否则 CRLF 的画布每次都会被判成「变了」而白写一次盘。
  if (!previous || previous.content === (noteKind(previous) === "canvas" ? content : normalizeEol(content))) return;
  // 记录「内存这一版是第几次编辑」：跨设备同步的本地改动判据（取代 mtime 比较）。
  fileStates.noteEdited(id);
  const next = refresh(previous, content);
  next.updatedAt = Date.now();
  if (inTrash) setState((prev) => ({ ...prev, trash: { ...prev.trash, [id]: next } }));
  else patchNotes((notes) => ({ ...notes, [id]: next }));
  markDirty(id);
  if (options.immediate) void flushNote(id).catch(() => undefined);
  else persistNoteSoon(id);
  // 占位名笔记的「停笔 5 秒落盘」：所有编辑入口都汇到这里（编辑器、快照恢复、剪藏追加前的
  // flush、导入），挂在别处就要挂多次。定时器**按笔记 id 独立**，与 `writeTimers` /
  // `scheduleMeta` 互不取消（一个是 450ms 的写盘、一个是 700ms 的元数据，语义完全不同）。
  // 回收站里的笔记不参与（`shouldAutoRename` 的条件 1 会拦掉）。
  scheduleAutoRename(id);
  maybeSnapshot(previous, next);
}

interface LegacyAssetsMovePlan {
  from: Id;
  to: Id;
  caseOnly: boolean;
}

/**
 * 在搬笔记**之前**确认旧布局附件目录跟着它去哪，以及终点有没有冲突。
 *
 * 冲突必须在笔记移动前抛错：否则笔记已经换了路径，目录却留在原处，正文引用立刻指空。
 * 目标存在时不合并、不覆盖 —— 那个目录可能属于同名的另一篇笔记。
 */
async function planLegacyAssetsMove(
  target: FileSystemBackend,
  fromNote: Id,
  toNote: Id,
): Promise<LegacyAssetsMovePlan | null> {
  const from = legacyAssetsDirFor(fromNote);
  const to = legacyAssetsDirFor(toNote);
  if (from === to || !(await target.exists(from))) return null;
  const caseOnly = from.toLowerCase() === to.toLowerCase();
  if (!caseOnly && (await target.exists(to))) {
    throw new Error(`旧附件目录已存在，未覆盖：${to}`);
  }
  return { from, to, caseOnly };
}

/** 把已经预检过的旧布局附件目录搬到新笔记旁边。失败只报告，不回滚已经落位的笔记。 */
async function moveLegacyAssets(
  target: FileSystemBackend,
  plan: LegacyAssetsMovePlan | null,
): Promise<{ moved: boolean; warning: string | null }> {
  if (!plan) return { moved: false, warning: null };
  try {
    await target.mkdir(parentPath(plan.to)).catch(() => undefined);
    if (plan.caseOnly) {
      const token = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      const temp = joinPath(parentPath(plan.from), `.opennote-tmp-${token}.assets`);
      await target.move(plan.from, temp);
      try {
        await target.move(temp, plan.to);
      } catch (error) {
        await target.move(temp, plan.from).catch(() => undefined);
        throw error;
      }
    } else {
      await target.move(plan.from, plan.to);
    }
    return { moved: true, warning: null };
  } catch (error) {
    console.warn("[opennote] 旧布局附件目录未能跟随笔记", plan.from, error);
    return { moved: false, warning: `旧附件目录没能移动到 ${plan.to}` };
  }
}

function combineWarnings(...warnings: Array<string | null>): string | null {
  const values = warnings.filter((warning): warning is string => Boolean(warning));
  return values.length ? values.join("；") : null;
}

/** 画布视口的键跟着文件走（进回收站与恢复这两条不走 `remapIds()`，要单独搬）。 */
function moveCanvasViewport(from: Id, to: Id): void {
  const viewport = meta.canvasViewport?.[from];
  if (!viewport) return;
  const next: Record<Id, CanvasViewport> = { ...(meta.canvasViewport ?? {}) };
  delete next[from];
  next[to] = viewport;
  meta = { ...meta, canvasViewport: next };
  scheduleMeta(400);
}

/** 画布真的没了：视口一起清账（删文件夹 / 彻底删除 / 清空回收站）。 */
function dropCanvasViewport(within: (path: Id) => boolean): void {
  if (!meta.canvasViewport) return;
  const next: Record<Id, CanvasViewport> = {};
  for (const [path, viewport] of Object.entries(meta.canvasViewport)) {
    if (!within(path)) next[path] = viewport;
  }
  meta = { ...meta, canvasViewport: Object.keys(next).length ? next : undefined };
  scheduleMeta(400);
}

export async function renameNote(id: Id, title: string): Promise<void> {
  const note = libraryStore.get().notes[id];
  const target = backend;
  if (!note || !target) return;
  const clean = sanitizeName(title, "无标题");
  const requested = joinPath(parentPath(id), `${clean}${extName(id) || ".md"}`);
  if (requested === id) return;
  // 用户显式改名 ⇒ 这篇笔记的自动改名必须立刻收手：取消待执行的定时器 + 打 30 秒静默期
  // 时间戳（否则「用户点了重命名 → 旧标题 5 秒后把名字顶回去」）。新名字不是占位名的话，
  // 它本来就不再是自动改名的候选。
  cancelAutoRename(id);
  const renamedAt = Date.now();
  explicitRenamedAt.set(id, renamedAt);
  // Only the casing changes: a temp-name round trip is what every backend
  // accepts on a case-insensitive disk, while uniquePath() would hand back
  // "名字 2.md" because exists() still sees the file itself (D07).
  const caseOnly = requested.toLowerCase() === id.toLowerCase();
  const taken = new Set(Object.keys(libraryStore.get().notes));
  taken.delete(id);
  try {
    await flushNote(id);
    const nextPath = caseOnly ? requested : await resolveAvailablePath(target, requested, taken, id);
    const legacyPlan = await planLegacyAssetsMove(target, id, nextPath);
    if (caseOnly) await moveCaseOnly(target, id, nextPath);
    else await target.move(id, nextPath);
    remapIds(id, nextPath);
    await moveHistory(target, id, nextPath);
    const legacy = await moveLegacyAssets(target, legacyPlan);
    const assets = await rebaseNoteAssets(target, id, nextPath, legacy.moved);
    if (assets.content) patchNoteContent(nextPath, assets.content);
    const warning = combineWarnings(legacy.warning, assets.warning);
    if (warning) reportError(new Error(warning), "重命名已完成，但附件未完全处理");
    // 引用跟随：所有画布里 file===旧路径 的文件卡片改写到新路径（详见 rewriteCanvasRefs）。
    rewriteCanvasRefs(id, nextPath);
    // 显示名就是文件名：`remapIds` 已按落盘名（撞名时是 `系统设计 2`）重算了 `title`。
    patchNotes((notes) => (notes[nextPath] ? { ...notes, [nextPath]: { ...notes[nextPath], updatedAt: Date.now() } } : notes));
    explicitRenamedAt.delete(id);
    explicitRenamedAt.set(nextPath, renamedAt);
  } catch (error) {
    reportError(error, "重命名失败");
  }
}

export function setStarred(id: Id, starred: boolean): void {
  const note = libraryStore.get().notes[id];
  if (!note) return;
  patchNotes((notes) => ({ ...notes, [id]: { ...note, starred } }));
  const set = new Set(meta.starred);
  if (starred) set.add(id);
  else set.delete(id);
  meta = { ...meta, starred: [...set] };
  scheduleMeta(200);
}

/**
 * The sidebar tab is real state: it lives in the local UI settings and travels
 * with the notebook's state.json (D27).
 */
export function setSidebarTab(tab: SidebarTab): void {
  if (!isSidebarTab(tab)) return;
  if (getUi().sidebarTab !== tab) patchUi({ sidebarTab: tab });
  meta = { ...meta, ui: { ...(meta.ui ?? {}), sidebarTab: tab } };
  scheduleMeta();
}

/**
 * `moveNote()` 的结果。
 *
 * 为什么不是 `void`：搬一篇笔记有**两件事**可能各自成败 —— 笔记文件搬没搬成，以及
 * 按笔记名派生的附件目录有没有跟着搬。第二件失败时笔记已经在新位置了，正文里的
 * `./笔记名.assets/x.png` 会指到别处（或者指空），**而界面上没有任何东西说这件事**。
 * 所以把结果交回调用方，由它决定说什么；拖放那些不看结果的调用方仍然可以忽略它。
 */
export interface MoveNoteResult {
  /** 笔记移动后的实际路径；失败、空操作、或路径其实没变时为 `null`。 */
  path: Id | null;
  /** 笔记已就位、但附件目录没能跟过来的原因（有值 = 必须如实告诉用户）。 */
  assetsWarning: string | null;
}

const NO_MOVE: MoveNoteResult = { path: null, assetsWarning: null };

/** `collectWarning`：附件告警不当场报，放进返回值里，由批量操作合并成一条说。 */
interface WarningOptions {
  collectWarning?: boolean;
}

export async function moveNote(id: Id, folderId: Id | null): Promise<MoveNoteResult> {
  const note = libraryStore.get().notes[id];
  const target = backend;
  if (!note || !target || (note.folderId ?? null) === folderId) return NO_MOVE;
  const taken = new Set(Object.keys(libraryStore.get().notes));
  taken.delete(id);
  const requested = joinPath(folderId ?? "", baseName(id));
  try {
    cancelAutoRename(id);
    await flushNote(id);
    const nextPath = await resolveAvailablePath(target, requested, taken, id);
    // Same file, only the folder name differs in casing: it is already there.
    if (nextPath.toLowerCase() === id.toLowerCase()) return NO_MOVE;
    const legacyPlan = await planLegacyAssetsMove(target, id, nextPath);
    await target.move(id, nextPath);
    remapIds(id, nextPath);
    await moveHistory(target, id, nextPath);
    const legacy = await moveLegacyAssets(target, legacyPlan);
    // 换目录 = 引用前缀变了 ⇒ 把指向共享 `.assets/` 的引用按新位置重算（图片本身不搬）。
    const assets = await rebaseNoteAssets(target, id, nextPath, legacy.moved);
    if (assets.content) patchNoteContent(nextPath, assets.content);
    // 引用跟随：目录层数变了，卡片里的路径要落到新位置。
    rewriteCanvasRefs(id, nextPath);
    return { path: nextPath, assetsWarning: combineWarnings(legacy.warning, assets.warning) };
  } catch (error) {
    reportError(error, "移动笔记失败");
    return NO_MOVE;
  }
}

export function duplicateNote(id: Id): Note | null {
  const note = libraryStore.get().notes[id];
  if (!note) return null;
  // 画布副本：扩展名必须是 .canvas、内容原样拷贝 —— 走 createNote 会产出
  // 「装着 JSON 的 .md」，视图层按 kind 打开就废了。
  if (noteKind(note) === "canvas") {
    return createCanvasNote({ folderId: note.folderId, content: note.content, title: `${note.title} 副本` });
  }
  // HTML 页面副本同理：保留原扩展名（`.html` / `.htm`），正文逐字节拷贝。
  if (noteKind(note) === "html") {
    return createFileNote(extName(note.id) || ".html", "未命名页面", {
      folderId: note.folderId,
      content: note.content,
      title: `${note.title} 副本`,
    });
  }
  const copy = createNote({ folderId: note.folderId, content: note.content, title: `${note.title} 副本` });
  return copy;
}

export function touchNoteOpened(id: Id): void {
  const note = libraryStore.get().notes[id];
  if (!note) return;
  patchNotes((notes) => ({ ...notes, [id]: { ...note, openedAt: Date.now() } }));
  meta = { ...meta, lastOpened: id };
  scheduleMeta(1200);
}

/* --------------------------------------------------------------------- trash */

/**
 * 图片**不再跟着笔记搬**（0.4.0 用户裁定：整库共用一个 `.assets/`，git 里只有一个附件目录）。
 *
 * 取而代之的是**改写正文引用**：笔记换了目录层数，`../../.assets/x.png` 这段前缀就得跟着变，
 * 否则「编辑器里能显示、搬一次变裂图」——而且不报错。
 *
 * 共享 `.assets/` 的护栏：
 *   1. **同目录改名不动共享引用**（层数没变、前缀没变）——绝大多数改名走这条，零风险；
 *   2. 只改**字面指向共享 `.assets/`** 的引用（`rebaseSharedAssetRefs`）：公共
 *      `assets/<笔记名>/…` 一格不碰。
 * 只有当这篇笔记自己的旧布局目录真的跟着搬了（`legacyAssetsMoved`）时，才改写
 * `<旧 stem>.assets/…`；目录没搬却先改字面量只会把引用指向不存在的路径。
 *
 * 返回值：`content` = **新的正文**（没变 = `null`）；`warning` = 必须如实告诉用户的那句话
 * （写盘/读盘失败时非空，绝不假装成功）。
 */
async function rebaseNoteAssets(
  target: FileSystemBackend,
  fromNote: Id,
  toNote: Id,
  legacyAssetsMoved = false,
): Promise<{ content: string | null; warning: string | null }> {
  const nothing = { content: null, warning: null };
  if (fromNote === toNote) return nothing;
  // 画布里没有 Markdown 图片引用可重算（file 卡片指笔记、不指图片），
  // 把 JSON 正文送进 rebaseSharedAssetRefs 只会白读白写一次。
  // HTML 页面同理：入库时资源已内联，没有 `.assets/` 引用要跟着目录层数重算。
  if (!isMarkdownPath(fromNote) || !isMarkdownPath(toNote)) return nothing;
  const sharedMoved = parentPath(fromNote) !== parentPath(toNote);
  if (!sharedMoved && !legacyAssetsMoved) return nothing;
  const content = await readOptionalText(target, toNote).catch(() => undefined);
  if (content === undefined) {
    // 读不到就什么都不做：笔记文件已经搬好了，引用最多维持原样，不会更坏。
    return { content: null, warning: `图片引用没能随笔记更新（读不到 ${toNote}）` };
  }
  let next = sharedMoved ? rebaseSharedAssetRefs(content, toNote) : content;
  if (legacyAssetsMoved) next = rebaseLegacyAssetRefs(next, fromNote, toNote);
  if (next === content) return nothing;
  try {
    await target.writeText(toNote, next);
  } catch (error) {
    reportError(error, "图片引用未更新");
    return { content: null, warning: `图片引用没能随笔记更新：${toNote}` };
  }
  return { content: next, warning: null };
}

/** `path` 是笔记在回收站里的路径。 */
export async function trashNote(id: Id, options: WarningOptions = {}): Promise<MoveNoteResult> {
  const note = libraryStore.get().notes[id];
  const target = backend;
  if (!note || !target) return NO_MOVE;
  const requested = joinPath(TRASH_DIR, id);
  const taken = new Set(Object.keys(libraryStore.get().trash));
  try {
    cancelAutoRename(id);
    await flushNote(id);
    const trashPath = await resolveAvailablePath(target, requested, taken, id);
    const legacyPlan = await planLegacyAssetsMove(target, id, trashPath);
    await target.move(id, trashPath);
    await moveHistory(target, id, trashPath);
    const legacy = await moveLegacyAssets(target, legacyPlan);
    // 回收站比工作区深两层 ⇒ 指向共享 `.assets/` 的引用要跟着加前缀，
    // 否则「删了再恢复」或「在回收站里看一眼」时图片全是裂图（而且不报错）。
    const assets = await rebaseNoteAssets(target, id, trashPath, legacy.moved);
    const warning = combineWarnings(legacy.warning, assets.warning);
    if (warning && !options.collectWarning) reportError(new Error(warning), "已移入回收站，但附件未完全处理");
    // 画布视口跟到回收站路径下：恢复时还要用（restoreNote 会把它搬到最终路径）。
    moveCanvasViewport(id, trashPath);
    const current = libraryStore.get().notes[id] ?? note;
    setState((prev) => {
      const notes = { ...prev.notes };
      delete notes[id];
      return {
        ...prev,
        notes,
        trash: {
          ...prev.trash,
          [trashPath]: {
            ...current,
            content: assets.content ?? current.content,
            id: trashPath,
            title: titleOf(trashPath),
            trashed: true,
            trashedAt: Date.now(),
          },
        },
      };
    });
    closeTab(id);
    return { path: trashPath, assetsWarning: warning };
  } catch (error) {
    reportError(error, "移入回收站失败");
    return NO_MOVE;
  }
}

/**
 * `id` 是笔记在回收站里的路径；返回的 `path` 是恢复后的路径。
 * `to` = 它原来的路径，撤回时要给：回收站里已有同名的时，回收站里的名字带序号，从那儿推不回原名。
 */
export async function restoreNote(id: Id, options: WarningOptions & { to?: Id } = {}): Promise<MoveNoteResult> {
  const note = libraryStore.get().trash[id];
  const target = backend;
  if (!note || !target) return NO_MOVE;
  const original = options.to ?? (id.startsWith(`${TRASH_DIR}/`) ? id.slice(TRASH_DIR.length + 1) : baseName(id));
  const taken = new Set(Object.keys(libraryStore.get().notes));
  try {
    cancelAutoRename(id);
    await flushAll();
    const nextPath = await resolveAvailablePath(target, original, taken, id);
    const legacyPlan = await planLegacyAssetsMove(target, id, nextPath);
    await target.move(id, nextPath);
    await moveHistory(target, id, nextPath);
    // 引用跟随（恢复）：进回收站时引用没改写过，所以既有引用仍是 original —— 把它
    // 落到恢复后的最终路径（可能带序号）。防御性再改写一次回收站路径，真写了它的卡片
    // 也不该留着指空。
    rewriteCanvasRefs(original, nextPath);
    rewriteCanvasRefs(id, nextPath);
    const sourceAssets = joinPath(parentPath(id), ASSETS_DIR);
    const restoredAssets = joinPath(parentPath(nextPath), ASSETS_DIR);
    if (await target.exists(sourceAssets) && !(await target.exists(restoredAssets))) {
      await target.move(sourceAssets, restoredAssets);
    }
    const legacy = await moveLegacyAssets(target, legacyPlan);
    // 共享 `.assets/` 的引用按恢复后的路径重算前缀（回收站深两层，回来就要去掉）。
    const assets = await rebaseNoteAssets(target, id, nextPath, legacy.moved);
    const warning = combineWarnings(legacy.warning, assets.warning);
    if (warning && !options.collectWarning) reportError(new Error(warning), "已恢复，但附件未完全处理");
    // 恢复后的路径可能带序号（`第一章 2.md`）：视口的键跟着落到最终路径上。
    moveCanvasViewport(id, nextPath);
    setState((prev) => {
      const trash = { ...prev.trash };
      delete trash[id];
      return {
        ...prev,
        trash,
        notes: {
          ...prev.notes,
          [nextPath]: {
            ...note,
            content: assets.content ?? note.content,
            id: nextPath,
            title: titleOf(nextPath),
            folderId: parentPath(nextPath) || null,
            starred: note.starred || meta.starred.includes(nextPath),
            trashed: false,
            trashedAt: null,
          },
        },
      };
    });
    // Rebuild every ancestor folder node, otherwise a restore into a folder
    // that only existed inside the trash is invisible in the tree (D09).
    for (const ancestor of ancestorPaths(nextPath)) {
      const known = libraryStore.get().folders[ancestor];
      if (!known) patchFolders((folders) => ({ ...folders, [ancestor]: makeFolder(ancestor, Date.now()) }));
      expandFolder(ancestor);
    }
    // 这篇笔记正开着时，标签跟着文件走：回收站里打开、恢复后仍停在编辑器里
    //（条目 id 变了 = 标签里的旧 id 失效，App 会把它当成「没有这篇笔记」而清掉 active）。
    const ui = getUi();
    if (ui.tabs.includes(id)) {
      patchUi({
        tabs: ui.tabs.map((tab) => (tab === id ? nextPath : tab)),
        activeId: ui.activeId === id ? nextPath : ui.activeId,
      });
    }
    return { path: nextPath, assetsWarning: warning };
  } catch (error) {
    await rescanWorkspace().catch(() => undefined);
    // 重扫会按「扫描期间的新错误」清理旧 error；恢复失败本身必须留在界面上。
    reportError(error, "恢复失败");
    return NO_MOVE;
  }
}

/** `a/b/c.md` → ["a", "a/b"] */
function ancestorPaths(path: Id): Id[] {
  const out: Id[] = [];
  let current = parentPath(path);
  while (current) {
    out.unshift(current);
    current = parentPath(current);
  }
  return out;
}

/** Notes still living in (or trashed from) `dir`, so a purge keeps their images (D16). */
function otherNoteInFolder(dir: Id, except: Id, purging?: ReadonlySet<Id>): boolean {
  const state = libraryStore.get();
  const inside = (path: Id) => (dir ? path.startsWith(`${dir}/`) : true);
  for (const note of [...Object.values(state.notes), ...Object.values(state.trash)]) {
    if (note.id === except || purging?.has(note.id)) continue;
    if ((note.folderId ?? "") === dir) return true;
    // A trashed note keeps the path it came from; it may be restored later.
    if (inside(note.id) || inside(note.id.slice(`${TRASH_DIR}/`.length))) return true;
  }
  return false;
}

/**
 * Snapshots and the note's own images used to outlive the note (D16).
 *
 * 三处各自清算，顺序就是「最专属 → 最公共」：
 *   1. 前像目录（`history/<id>`）—— 只属于这一篇，直接删；
 *   2. **旧布局**的 `<笔记名>.assets/` —— 也只属于这一篇（它是按笔记名派生的），跟着删；
 *   3. **共享 `.assets/`** —— 这里**只删这篇笔记正文真正引用的那些文件**。
 *      曾经这里是 `remove(assetsDirFor(id), { recursive: true })`：落点改成整库一个
 *      `.assets/` 之后，那句话的含义就变成「删掉这一整本笔记的图片」——**别人的图一起没**。
 *      所以必须按引用挑（`sharedAssetFilesIn`），而且别的笔记也引用同一个文件时**不删**。
 *   4. 老的公共 `<目录>/assets/`：只有那个目录里没有别的笔记时才收（图可能是邻居的）。
 */
async function removeNoteArtifacts(target: FileSystemBackend, id: Id, purging?: ReadonlySet<Id>): Promise<void> {
  const history = joinPath(HISTORY_DIR, id);
  if (await target.exists(history)) await target.remove(history, { recursive: true });

  // 旧布局的自有附件目录（按笔记名派生）：笔记真删了它就该消失，否则回收站里永远留着孤儿图片。
  const legacyOwn = legacyAssetsDirFor(id);
  if (await target.exists(legacyOwn)) await target.remove(legacyOwn, { recursive: true });

  await removeSharedAssetsOfNote(target, id, purging);

  const folders = new Set<Id>([parentPath(id)]);
  // A trashed note keeps the path it came from, and its images stay there.
  if (id.startsWith(`${TRASH_DIR}/`)) folders.add(parentPath(id.slice(TRASH_DIR.length + 1)));
  for (const dir of folders) {
    const assets = joinPath(dir, ASSETS_DIR);
    if (!(await target.exists(assets))) continue;
    if (otherNoteInFolder(dir, id, purging)) continue;
    await target.remove(assets, { recursive: true });
  }
}

/**
 * 共享 `.assets/` 里属于**这一篇**的文件：正文引用得到、且没有别的笔记也引用同一个文件。
 *
 * 「别的笔记也引用」这一条是必要的：复制笔记（`duplicateNote`）与手工复用都会让两篇笔记
 * 指向同一个文件，按引用删就会把还活着的那篇的图删掉。邻居的正文就在内存里（`content`），
 * 判断是白拿的。
 */
async function removeSharedAssetsOfNote(target: FileSystemBackend, id: Id, purging?: ReadonlySet<Id>): Promise<void> {
  const state = libraryStore.get();
  const note = state.notes[id] ?? state.trash[id];
  if (!note) return;
  const dir = assetsDirFor();
  if (!(await target.exists(dir))) return;
  /*
   * 正文可以来自磁盘或同步，**不能信**：`![x](.assets/../../secret.md)` 的捕获会交给
   * `joinPath` 归一，`..` 一解析就落到 `.assets/` 外的工作区根（甚至 `.opennote/`）。
   * 只认解析后仍严格落在共享目录里的引用 —— 空路径和 `.assets` 自己也不行。
   * 同一文件的不同写法（`sub/../x.png` 与 `x.png`）先归一，再和别的笔记比对；
   * 否则它们能绕过「别的笔记也引用就不删」这条判断。
   */
  const insideSharedDir = (file: string): string | null => {
    const targetPath = joinPath(dir, file);
    return targetPath.startsWith(`${dir}/`) ? targetPath.slice(dir.length + 1) : null;
  };
  const mine = new Set<string>();
  for (const file of sharedAssetFilesIn(note.content)) {
    const relative = insideSharedDir(file);
    if (relative) mine.add(relative);
  }
  if (!mine.size) return;
  const others = new Set<string>();
  for (const item of [...Object.values(state.notes), ...Object.values(state.trash)]) {
    if (item.id === id || purging?.has(item.id)) continue;
    for (const file of sharedAssetFilesIn(item.content)) {
      const relative = insideSharedDir(file);
      if (relative) others.add(relative);
    }
  }
  for (const file of mine) {
    if (others.has(file)) continue;
    try {
      await target.remove(joinPath(dir, file));
    } catch {
      /* 已经不在了：按「删过了」处理，不报错 */
    }
  }
  try {
    const left = await target.list(dir);
    if (!left.length) await target.remove(dir);
  } catch {
    /* 目录已经没了：不是失败 */
  }
}

export async function purgeNote(id: Id): Promise<void> {
  const target = backend;
  if (!target) return;
  try {
    await target.remove(id, { recursive: true });
    await removeNoteArtifacts(target, id);
    dropAutoRenameState((path) => path === id);
    dropCanvasViewport((path) => path === id);
    setState((prev) => {
      const trash = { ...prev.trash };
      delete trash[id];
      return { ...prev, trash };
    });
  } catch (error) {
    reportError(error, "删除失败");
  }
}

/** 返回清掉了几条；没清成是 `null`。 */
export async function emptyTrash(): Promise<number | null> {
  const target = backend;
  if (!target) return null;
  const ids = Object.keys(libraryStore.get().trash);
  const purging = new Set(ids);
  const count = ids.length;
  try {
    for (const id of ids) await removeNoteArtifacts(target, id, purging);
    if (await target.exists(TRASH_DIR)) await target.remove(TRASH_DIR, { recursive: true });
    dropAutoRenameState((path) => path === TRASH_DIR || path.startsWith(`${TRASH_DIR}/`));
    dropCanvasViewport((path) => path === TRASH_DIR || path.startsWith(`${TRASH_DIR}/`));
    setState((prev) => ({ ...prev, trash: {} }));
    return count;
  } catch (error) {
    reportError(error, "清空回收站失败");
    return null;
  }
}

/* ------------------------------------------------------------------- folders */

export function createFolder(name: string, parentId: Id | null = null): Folder {
  const folderName = sanitizeName(name, "新文件夹");
  const requested = joinPath(parentId ?? "", folderName);
  const taken = new Set(Object.keys(libraryStore.get().folders));
  const path = uniquePath(requested, taken);
  const folder: Folder = {
    id: path,
    name: baseName(path),
    parentId: parentId ?? null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  patchFolders((folders) => ({ ...folders, [path]: folder }));
  expandFolder(path);
  const target = backend;
  if (target) preflightCreateFolder(target, folder, requested, taken);
  return folder;
}

/** A folder that only differs in casing from one on disk must not be created twice (D30). */
function preflightCreateFolder(target: FileSystemBackend, folder: Folder, requested: string, taken: Set<string>): void {
  const id = folder.id;
  let settle!: () => void;
  const gate = new Promise<void>((resolve) => { settle = resolve; });
  createGuards.set(id, gate);
  void (async () => {
    let path = id;
    try {
      if (backend === target) {
        path = await resolveAvailablePath(target, requested, taken);
        if (path !== id) {
          remapIds(id, path, { prefix: true });
          replaceExpandedId(id, path);
          // Callers keep the object they got back; let them see the final id.
          folder.id = path;
          folder.name = baseName(path);
        }
      }
    } catch (error) {
      reportError(error, "新建文件夹失败");
    } finally {
      createGuards.delete(id);
      settle();
    }
    if (backend !== target) return;
    try {
      await target.mkdir(path);
    } catch (error) {
      reportError(error, "新建文件夹失败");
      rollbackFolder(target, path);
    }
  })();
}

/**
 * The folder node was published before the disk was asked to create it; if that
 * fails the node has to go, otherwise the tree shows a folder that does not
 * exist and every note "inside" it keeps failing to write (D26).
 */
function rollbackFolder(target: FileSystemBackend, path: Id): void {
  if (backend !== target) return;
  const index = folderIndexOf(getLibrary());
  // Anything the user managed to put inside in the meantime keeps the node alive.
  if (index.notesByFolder.get(path)?.length) return;
  if (index.childFolders.get(path)?.length) return;
  patchFolders((folders) => {
    if (!folders[path]) return folders;
    const next = { ...folders };
    delete next[path];
    return next;
  });
  patchUi({ expanded: getUi().expanded.filter((id) => id !== path) });
}

export async function renameFolder(id: Id, name: string): Promise<void> {
  const folder = libraryStore.get().folders[id];
  const target = backend;
  if (!folder || !target) return;
  const clean = sanitizeName(name, "文件夹");
  const nextPath = joinPath(parentPath(id), clean);
  if (nextPath === id) return;
  const caseOnly = nextPath.toLowerCase() === id.toLowerCase();
  try {
    if (!caseOnly && (await target.exists(nextPath))) throw new Error(`目标文件夹已存在：${nextPath}`);
    await flushAll();
    if (caseOnly) await moveCaseOnly(target, id, nextPath);
    else await target.move(id, nextPath);
    remapIds(id, nextPath, { prefix: true });
    // One directory move carries the history of every note below it (D15).
    await moveHistory(target, id, nextPath);
    // 引用跟随（与 moveFolder 同款）：改名目录 = 目录下所有笔记路径整体换前缀，
    // 画布里的文件卡片按前缀改写到新前缀（后缀保留）。
    rewriteCanvasRefs(id, nextPath, { prefix: true });
  } catch (error) {
    reportError(error, "重命名文件夹失败");
  }
}

export function descendantFolderIds(id: Id, folders = libraryStore.get().folders): Id[] {
  const out: Id[] = [];
  const walk = (parent: Id) => {
    for (const folder of Object.values(folders)) {
      if (folder.parentId === parent) {
        out.push(folder.id);
        walk(folder.id);
      }
    }
  };
  walk(id);
  return out;
}

export function isDescendant(candidate: Id, ancestor: Id): boolean {
  return descendantFolderIds(ancestor).includes(candidate);
}

/**
 * 返回里面的东西去了哪：`trash` 是文件夹在回收站里的路径（撤回要用，见 `restoreFolder`），
 * `promote` 是上一级文件夹（根目录是空串）。没删成是 `null`。
 */
export async function deleteFolder(id: Id, mode: "trash" | "promote"): Promise<Id | null> {
  const folder = libraryStore.get().folders[id];
  const target = backend;
  if (!folder || !target) return null;
  const within = (path: Id): boolean => path === id || path.startsWith(`${id}/`);
  let movedTo: Id | null = null;
  try {
    await flushAll();
    if (mode === "trash") {
      const requested = joinPath(TRASH_DIR, id);
      const taken = new Set<string>();
      const trashPath = await resolveAvailablePath(target, requested, taken);
      // Move the entire directory, including nested notes and their assets,
      // before touching the in-memory tree. No recursive delete follows this.
      await target.move(id, trashPath);
      movedTo = trashPath;
      await moveHistory(target, id, trashPath);
      meta = {
        ...meta,
        starred: meta.starred.filter((path) => !within(path)),
        expanded: meta.expanded.filter((path) => !within(path)),
        lastOpened: meta.lastOpened && within(meta.lastOpened) ? null : meta.lastOpened,
      };
      // Text typed while the directory was moving still belongs to these notes:
      // let their ids follow the files into the trash, so the pending flush
      // lands in the trashed copy instead of being rolled back by the rescan (D01).
      for (const noteId of Object.keys(libraryStore.get().notes)) {
        if (!within(noteId)) continue;
        remapIds(noteId, `${trashPath}${noteId.slice(id.length)}`);
      }
    } else {
      const parent = folder.parentId ?? "";
      const entries = await target.list(id);
      // Preflight every destination so assets/ and markdown relative links keep
      // their names. A conflict leaves the original directory untouched.
      for (const entry of entries) {
        if (await target.exists(joinPath(parent, entry.name))) {
          throw new Error(`上级目录已有同名文件或文件夹：${entry.name}`);
        }
      }
      for (const entry of entries) {
        const source = joinPath(id, entry.name);
        const destination = joinPath(parent, entry.name);
        await target.move(source, destination);
        remapIds(source, destination, { prefix: entry.kind === "directory" });
        await moveHistory(target, source, destination);
        // 提升到上级目录：卡片引用跟着每一条实际移动（目录条目开前缀匹配）。
        rewriteCanvasRefs(source, destination, { prefix: entry.kind === "directory" });
      }
      // Everything moved out, so the now-empty directory must go recursively:
      // `recursive: false` throws ERR_FS_EISDIR on the desktop backend (D06).
      await target.remove(id, { recursive: true });
      movedTo = parent;
      meta = { ...meta, expanded: meta.expanded.filter((path) => !within(path)) };
    }
    patchUi({ expanded: getUi().expanded.filter((path) => !within(path)) });
    await flushMeta();
    await rescanWorkspace();
  } catch (error) {
    await rescanWorkspace().catch(() => undefined);
    // 重扫会清掉旧的 error，得放在后面说（同 restoreNote）。
    reportError(error, "删除文件夹失败");
  }
  return movedTo;
}

/**
 * 把 `deleteFolder(id, "trash")` 移走的文件夹整个搬回原处（里面的附件、空文件夹一起），
 * 返回落到的路径；原处已经有同名的就带序号。
 */
export async function restoreFolder(trashPath: Id, id: Id): Promise<Id | null> {
  const target = backend;
  if (!target) return null;
  try {
    await flushAll();
    const nextPath = await resolveAvailablePath(target, id, new Set(), trashPath);
    await target.move(trashPath, nextPath);
    remapIds(trashPath, nextPath, { prefix: true });
    await moveHistory(target, trashPath, nextPath);
    // 进回收站时画布里的引用没动过，还是原路径：只有换了名字才要改写。
    if (nextPath !== id) rewriteCanvasRefs(id, nextPath, { prefix: true });
    await flushMeta();
    await rescanWorkspace();
    for (const ancestor of ancestorPaths(nextPath)) if (ancestor !== nextPath) expandFolder(ancestor);
    return nextPath;
  } catch (error) {
    await rescanWorkspace().catch(() => undefined);
    reportError(error, "恢复文件夹失败");
    return null;
  }
}

/** 返回移动后的路径；没移成、或路径没变时是 `null`。 */
export async function moveFolder(id: Id, parentId: Id | null): Promise<Id | null> {
  const folder = libraryStore.get().folders[id];
  const target = backend;
  if (!folder || !target || (folder.parentId ?? null) === (parentId ?? null)) return null;
  if (parentId && (parentId === id || isDescendant(parentId, id))) return null;
  const nextPath = joinPath(parentId ?? "", baseName(id));
  try {
    // A folder name that already exists under a different casing is the same
    // directory on a case-insensitive disk: silently "moving" into it is what
    // produced two ids pointing at one folder (D30).
    if (nextPath.toLowerCase() !== id.toLowerCase() && (await target.exists(nextPath))) {
      throw new Error(`目标文件夹已存在：${nextPath}`);
    }
    await flushAll();
    if (nextPath.toLowerCase() === id.toLowerCase()) return null;
    await target.move(id, nextPath);
    remapIds(id, nextPath, { prefix: true });
    await moveHistory(target, id, nextPath);
    // 目录整体搬家 ⇒ 目录下所有笔记的路径都换了前缀，画布引用按前缀跟随。
    rewriteCanvasRefs(id, nextPath, { prefix: true });
    if (parentId) expandFolder(parentId);
    return nextPath;
  } catch (error) {
    reportError(error, "移动文件夹失败");
    return null;
  }
}

export function folderPath(id: Id, folders = libraryStore.get().folders): Folder[] {
  const path: Folder[] = [];
  let cursor: Id | null = id;
  let guard = 0;
  while (cursor && guard < 64) {
    const folder: Folder | undefined = folders[cursor];
    if (!folder) break;
    path.unshift(folder);
    cursor = folder.parentId;
    guard += 1;
  }
  return path;
}

export function folderPathLabel(id: Id | null, folders = libraryStore.get().folders): string {
  if (!id) return "根目录";
  const parts = folderPath(id, folders).map((folder) => folder.name);
  return parts.length ? parts.join(" / ") : baseName(id);
}

/**
 * 文件夹树的**拍平**形态，给「移动到…」选择器用。
 *
 * 顺序与左栏文件树**逐字一致**（深度优先、同层按名字 `localeCompare`）：选择器里第 n 项
 * 和文件树里第 n 行指向同一个目录。两份各自排序的实现迟早会漂移，用户看到的就是
 * 「树里在上、选择器里在下」——所以这里复用 `childFolders()`（同一份排序）而不是再排一次。
 *
 * `currentFolderId` 那一项标成 `disabled`：把笔记移到它已经在的目录是一次空操作，
 * 与其让用户白点一次、再由数据层静默 return，不如在界面上就说「你已经在这儿了」。
 * 一次移一批、它们又不在同一个目录时没有「当前」，传 `undefined`。
 */
export function folderChoiceList(currentFolderId: Id | null | undefined, state = libraryStore.get()): FolderChoice[] {
  const out: FolderChoice[] = [];
  const walk = (parentId: Id | null, depth: number): void => {
    for (const folder of childFolders(state, parentId)) {
      out.push({
        id: folder.id,
        label: folder.name,
        path: folder.id,
        depth,
        disabled: folder.id === currentFolderId,
      });
      // 循环父链会让这里无限递归；`folderPath` 有 64 层护栏，这里也按同一个上限截断。
      if (depth < 64) walk(folder.id, depth + 1);
    }
  };
  walk(null, 0);
  return [
    { id: null, label: "笔记本根目录", path: "", depth: 0, disabled: currentFolderId === null },
    ...out,
  ];
}

/**
 * 「移动到…」选择器树形视图的一个节点：候选项 + 它的孩子。
 *
 * 界面层（`Overlays.tsx` 的 `FolderDialog`）拿它画可折叠的树；
 * 数据层只负责把拍平的候选挂回去，不做任何界面决定。
 */
export interface FolderChoiceNode {
  choice: FolderChoice;
  children: FolderChoiceNode[];
}

/**
 * 把 `folderChoiceList()` 的**拍平 DFS 序**按 `depth` 挂回树形。
 *
 * 为什么不从 `folders` 直接重建：候选列表里那些选择器专属的语义（根目录项、
 * 「置灰当前目录」）唯一的产地是 `folderChoiceList()`，树形只是同一份候选的另一种摆法
 * —— 从拍平结果重建，两边才不会各长各的。`depth` 在产出侧是逐层 +1 的（见上），
 * 所以一个按深度弹栈的扫描就足以还原父子。
 */
export function folderChoiceTree(choices: FolderChoice[]): FolderChoiceNode[] {
  const roots: FolderChoiceNode[] = [];
  const stack: FolderChoiceNode[] = [];
  for (const choice of choices) {
    const node: FolderChoiceNode = { choice, children: [] };
    while (stack.length && stack[stack.length - 1].choice.depth >= choice.depth) stack.pop();
    (stack.length ? stack[stack.length - 1].children : roots).push(node);
    stack.push(node);
  }
  return roots;
}

/**
 * 从根到 `id`（含）的**祖先链**。
 *
 * 给选择器在打开时把选中项沿途的分支全部展开：目标藏在收起的分支里，
 * 用户就看不见「我现在选的到底是哪」。
 */
export function folderChoiceTrail(choices: FolderChoice[], id: Id | null): FolderChoice[] {
  const stack: FolderChoice[] = [];
  for (const choice of choices) {
    while (stack.length && stack[stack.length - 1].depth >= choice.depth) stack.pop();
    stack.push(choice);
    if (choice.id === id) return [...stack];
  }
  return [];
}

/** Move the keys of an id-keyed map along with a rename/move. */
function remapKeyed<V>(map: Map<Id, V>, replace: (id: Id) => Id): void {
  for (const [key, value] of [...map]) {
    const id = replace(key);
    if (id === key) continue;
    map.delete(key);
    map.set(id, value);
  }
}

const remapListeners = new Set<(replace: (id: Id) => Id) => void>();

/**
 * 订阅「路径改了」（重命名 / 移动 / 自动改名 / 新建让位）。回调在任何 store 更新**之前**
 * 同步触发：编辑器靠它把「标签 → 常驻实例」的 key 搬到新路径，改名不再卸载重建
 * （否则光标、滚动、undo 全丢，自动改名后继续打字会落到文档开头）。
 */
export function onIdsRemapped(listener: (replace: (id: Id) => Id) => void): () => void {
  remapListeners.add(listener);
  return () => remapListeners.delete(listener);
}

/** Rewrite every id that starts with (or equals) `oldId` after a rename/move. */
function remapIds(oldId: Id, newId: Id, options: { prefix?: boolean } = {}): void {
  const replace = (value: Id): Id =>
    value === oldId ? newId : options.prefix && value.startsWith(`${oldId}/`) ? `${newId}${value.slice(oldId.length)}` : value;
  for (const listener of remapListeners) listener(replace);

  patchNotes((notes) => {
    const next: Record<Id, Note> = {};
    for (const [key, note] of Object.entries(notes)) {
      const id = replace(key);
      // 没被改到的笔记留着原对象：搜索文本按对象缓存，全换新会让一次改名冲掉整个笔记本的缓存。
      if (id === key) {
        next[id] = note;
        continue;
      }
      // 撞名让位（`系统设计 2.md`）会改 stem：显示名跟着新文件名走。
      next[id] = { ...note, id, title: titleOf(id), folderId: parentPath(id) || null };
    }
    return next;
  });
  patchFolders((folders) => {
    const next: Record<Id, Folder> = {};
    for (const [key, folder] of Object.entries(folders)) {
      const id = replace(key);
      // 上一层从新路径取：被移动的那个文件夹自己换了父级，旧 `parentId` 推不出来。
      next[id] = id === key ? folder : { ...folder, id, parentId: parentPath(id) || null, name: baseName(id) };
    }
    return next;
  });
  // Edits typed while the operation was in flight are keyed by the old id: they
  // must follow their note, or the text is silently dropped and `dirty` keeps a
  // ghost key forever (D01).
  const movedDirty: [Id, Id][] = [];
  setState((prev) => {
    const trash: Record<Id, Note> = {};
    for (const [key, note] of Object.entries(prev.trash)) {
      const id = replace(key);
      trash[id] = id === key ? note : { ...note, id, title: titleOf(id) };
    }
    const dirty: Record<Id, true> = {};
    for (const [key, value] of Object.entries(prev.dirty)) {
      const id = replace(key);
      if (id !== key) movedDirty.push([key, id]);
      dirty[id] = value;
    }
    return { ...prev, trash, dirty };
  });
  for (const [from, to] of movedDirty) {
    const timer = writeTimers.get(from);
    if (timer) {
      clearTimeout(timer);
      writeTimers.delete(from);
    }
    persistNoteSoon(to, 200);
  }
  fileStates.remap(replace);
  remapKeyed(stashKeys, replace);
  remapKeyed(lastSnapshotAt, replace);
  // 自动改名的状态也跟着走：定时器**必须按新路径重挂**（旧 id 上那个定时器的回调闭包
  // 指向的是一个已经不存在的路径），静默期/光标行/合成状态同理。
  moveAutoRenameState(oldId, newId, replace);
  const ui = getUi();
  const patch: Record<string, unknown> = {};
  if (ui.activeId) patch.activeId = replace(ui.activeId);
  if (ui.tabs.some((tab) => replace(tab) !== tab)) patch.tabs = ui.tabs.map(replace);
  // 开着的文件夹改名、移动之后还开着（树里选中的行也就还看得见）。
  if (ui.expanded.some((folder) => replace(folder) !== folder)) patch.expanded = ui.expanded.map(replace);
  if (Object.keys(patch).length) patchUi(patch as never);
  meta = {
    ...meta,
    starred: meta.starred.map(replace),
    expanded: meta.expanded.map(replace),
    lastOpened: meta.lastOpened ? replace(meta.lastOpened) : null,
    // 画布视口也是路径键：画布改名/移动后，它的「上次看到的位置」要跟过去。
    canvasViewport: meta.canvasViewport
      ? Object.fromEntries(Object.entries(meta.canvasViewport).map(([path, viewport]) => [replace(path), viewport]))
      : undefined,
  };
  scheduleMeta(400);
  // 文件夹改名 / 移动会换掉整个子树的笔记对象。
  if (options.prefix) warmSearchText(notesArray());
}

/* --------------------------------------------------------------- tree state */

export function expandFolder(id: Id): void {
  const ui = getUi();
  const expanded = ui.expanded.includes(id) ? ui.expanded : [...ui.expanded, id];
  patchUi({ expanded, collapsed: ui.collapsed.filter((folderId) => folderId !== id) });
  meta = { ...meta, expanded };
  scheduleMeta();
}

/**
 * 把一篇笔记的**祖先目录链全部展开**（0.4.0 用户要求：从搜索结果点开一篇笔记时，
 * 左侧目录层级也要跟着打开 —— 不然「这篇是从哪个目录来的」在树里看不到）。
 *
 * 用 `folderPath()` 走 `parentId` 链（文件夹 id 不是路径，不能靠字符串切分），
 * 逐个 `expandFolder()`：它同时维护 `ui.expanded` 与 `state.json` 的 meta，
 * 是「展开一个目录」的唯一实现，不在这里另写一份。
 */
export function revealNoteInTree(id: Id): void {
  const state = libraryStore.get();
  const note = state.notes[id] ?? state.trash[id];
  if (!note || !note.folderId) return;
  for (const folder of folderPath(note.folderId, state.folders)) expandFolder(folder.id);
}

export function collapseFolder(id: Id): void {
  const ui = getUi();
  const expanded = ui.expanded.filter((folderId) => folderId !== id);
  patchUi({
    expanded,
    collapsed: ui.collapsed.includes(id) ? ui.collapsed : [...ui.collapsed, id],
  });
  meta = { ...meta, expanded };
  scheduleMeta();
}

/* ---------------------------------------------------------------------- tabs */

export function openNote(id: Id, options: { activate?: boolean } = {}): void {
  // 回收站里的笔记也能「正常打开」（0.3.4 用户：「回收站其实它也只是一个普通的目录，
  // 就让这个文件正常一样打开就行，也不用给只读」）：它在 `library.trash` 里、
  // 路径仍是 `.opennote/trash/…`，打开的只是**这个文件**，不是把它恢复成普通笔记。
  const note = libraryStore.get().notes[id] ?? libraryStore.get().trash[id];
  if (!note) return;
  const ui = getUi();
  const tabs = ui.tabs.includes(id) ? ui.tabs : [...ui.tabs, id];
  if (options.activate === false) {
    patchUi({ tabs });
    return;
  }
  patchUi({ tabs, activeId: id });
  touchNoteOpened(id);
}

export function closeTab(id: Id): void {
  const ui = getUi();
  if (!ui.tabs.includes(id)) return;
  const index = ui.tabs.indexOf(id);
  const tabs = ui.tabs.filter((tabId) => tabId !== id);
  const activeId = ui.activeId === id ? (tabs[Math.min(index, tabs.length - 1)] ?? null) : ui.activeId;
  patchUi({ tabs, activeId });
}

export function cycleTab(direction: 1 | -1): void {
  const ui = getUi();
  if (ui.tabs.length < 2) return;
  const index = ui.activeId ? ui.tabs.indexOf(ui.activeId) : 0;
  const next = (index + direction + ui.tabs.length) % ui.tabs.length;
  patchUi({ activeId: ui.tabs[next] });
}

export function reconcileTabs(): void {
  const ui = getUi();
  const notes = libraryStore.get().notes;
  const tabs = ui.tabs.filter((id) => notes[id]);
  const activeId = ui.activeId && tabs.includes(ui.activeId) ? ui.activeId : (tabs[tabs.length - 1] ?? null);
  if (tabs.length !== ui.tabs.length || activeId !== ui.activeId) patchUi({ tabs, activeId });
}

/* ----------------------------------------------------------------- selectors */

export function sortNotes(notes: Note[], sort: SortKey): Note[] {
  const copy = [...notes];
  if (sort === "title") copy.sort((a, b) => a.title.localeCompare(b.title, "zh-Hans-CN"));
  else if (sort === "created") copy.sort((a, b) => b.createdAt - a.createdAt);
  else copy.sort((a, b) => b.updatedAt - a.updatedAt);
  return copy;
}

/* -------------------------------------------------------------- folder index */

/**
 * One `Map<folderId, Note[]>` per state object, built on first use (D25).
 *
 * The sidebar asks for every folder's notes and counters on every render, and
 * each of those used to walk all notes and rebuild the descendant list. The
 * cache is keyed by the state object itself: every mutation publishes a fresh
 * object (see `patchNotes`/`patchFolders`), so a stale index is impossible and
 * a superseded one is simply collected.
 */
interface FolderIndex {
  all: Note[];
  childFolders: Map<Id | null, Folder[]>;
  notesByFolder: Map<Id | null, Note[]>;
  totals: Map<Id, { notes: number; folders: number }>;
  scope: Map<Id, Set<Id>>;
  scopedNotes: Map<Id, Note[]>;
}

const folderIndexCache = new WeakMap<LibraryState, FolderIndex>();

function folderIndexOf(state: LibraryState): FolderIndex {
  const cached = folderIndexCache.get(state);
  if (cached) return cached;
  const all = Object.values(state.notes);
  const folders = Object.values(state.folders);
  const childFolders = new Map<Id | null, Folder[]>();
  for (const folder of folders) {
    const key = folder.parentId ?? null;
    const siblings = childFolders.get(key);
    if (siblings) siblings.push(folder);
    else childFolders.set(key, [folder]);
  }
  for (const siblings of childFolders.values()) {
    siblings.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
  }
  const notesByFolder = new Map<Id | null, Note[]>();
  for (const note of all) {
    const key = note.folderId ?? null;
    const list = notesByFolder.get(key);
    if (list) list.push(note);
    else notesByFolder.set(key, [note]);
  }
  // A single bottom-up pass gives every folder its descendant note/folder
  // counts, so `folderStats` becomes a lookup instead of a walk per folder.
  const totals = new Map<Id, { notes: number; folders: number }>();
  const visiting = new Set<Id>();
  const visit = (id: Id): { notes: number; folders: number } => {
    const known = totals.get(id);
    if (known) return known;
    // A parentId cycle would recurse forever; cut it at the closing edge.
    if (visiting.has(id)) return { notes: 0, folders: 0 };
    visiting.add(id);
    let notes = (notesByFolder.get(id) ?? []).length;
    let below = 0;
    for (const child of childFolders.get(id) ?? []) {
      const nested = visit(child.id);
      notes += nested.notes;
      below += 1 + nested.folders;
    }
    visiting.delete(id);
    const total = { notes, folders: below };
    totals.set(id, total);
    return total;
  };
  for (const folder of folders) visit(folder.id);
  const index: FolderIndex = { all, childFolders, notesByFolder, totals, scope: new Map(), scopedNotes: new Map() };
  folderIndexCache.set(state, index);
  return index;
}

/** `folderId` plus every folder below it, built once per state and folder. */
function scopeOf(index: FolderIndex, folderId: Id): Set<Id> {
  const cached = index.scope.get(folderId);
  if (cached) return cached;
  const scope = new Set<Id>([folderId]);
  const stack: Id[] = [folderId];
  while (stack.length) {
    const current = stack.pop() as Id;
    for (const child of index.childFolders.get(current) ?? []) {
      if (scope.has(child.id)) continue;
      scope.add(child.id);
      stack.push(child.id);
    }
  }
  index.scope.set(folderId, scope);
  return scope;
}

export function notesInFolder(
  state: LibraryState,
  folderId: Id | null | undefined,
  options: { descendants?: boolean; sort?: SortKey; includeTrashed?: boolean } = {},
): Note[] {
  const { descendants = false, sort = "updated", includeTrashed = false } = options;
  if (includeTrashed) return sortNotes(Object.values(state.trash), sort);
  const index = folderIndexOf(state);
  if (folderId === undefined) return sortNotes(index.all, sort);
  if (!descendants || folderId === null) {
    return sortNotes(index.notesByFolder.get(folderId ?? null) ?? [], sort);
  }
  let scoped = index.scopedNotes.get(folderId);
  if (!scoped) {
    const scope = scopeOf(index, folderId);
    scoped = index.all.filter((note) => note.folderId !== null && scope.has(note.folderId));
    index.scopedNotes.set(folderId, scoped);
  }
  return sortNotes(scoped, sort);
}

export function childFolders(state: LibraryState, parentId: Id | null): Folder[] {
  return [...(folderIndexOf(state).childFolders.get(parentId ?? null) ?? [])];
}

export function folderStats(state: LibraryState, folderId: Id): { notes: number; folders: number } {
  const total = folderIndexOf(state).totals.get(folderId);
  return total ? { notes: total.notes, folders: total.folders } : { notes: 0, folders: 0 };
}

export function starredNotes(state: LibraryState, sort: SortKey = "updated"): Note[] {
  return sortNotes(Object.values(state.notes).filter((note) => note.starred), sort);
}

export function trashedNotes(state: LibraryState): Note[] {
  return sortNotes(Object.values(state.trash), "updated");
}

export function allTags(state: LibraryState): { tag: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const note of Object.values(state.notes)) {
    for (const tag of note.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, "zh-Hans-CN"));
}

/**
 * 标签树的一个节点：「标签」页的数据源。标签按 `/` 切出层级（嵌套标签 `#os/linux`，
 * Obsidian 同款约定）—— 存储仍是 `note.tags` 里的扁平字符串，层级只在这里归并；
 * 中间段没有对应标签也会补出父节点（只出现 `a/b` 时 `a` 照样是可展开的分支）。
 */
export interface TagTreeNode {
  /** 完整标签（含父级路径），如 `os/linux`；scope 与展开状态都用它做键。 */
  path: string;
  /** 显示名：路径的最后一段，如 `linux`。 */
  name: string;
  /** 子标签分支。 */
  children: TagTreeNode[];
  /** 直接打了这个**完整**标签的笔记（不含子标签的）。 */
  notes: Note[];
  /** 自身 + 全部子孙标签的笔记数：分支收起时显示的那个数。 */
  total: number;
}

/**
 * 把 `note.tags` 归并成一棵标签树。与 `allTags` 的差异都在**视图语义**上：
 * - 回收站里的笔记不进来（`allTags` 连 trashed 一起数 —— 那是给命令面板留的候选全集）；
 * - 同一篇笔记重复写同一个标签只算一次（front matter 与正文 `#tag` 双写是常态）。
 */
export function tagTree(state: LibraryState, options: { sort?: SortKey } = {}): TagTreeNode[] {
  const { sort = "updated" } = options;
  const byPath = new Map<string, TagTreeNode>();

  /** 取（或建出）某个路径的节点，连同缺的祖先一起 —— 树的形状由用到的路径决定。 */
  const nodeFor = (path: string): TagTreeNode => {
    const existing = byPath.get(path);
    if (existing) return existing;
    const slash = path.lastIndexOf("/");
    const node: TagTreeNode = { path, name: path.slice(slash + 1), children: [], notes: [], total: 0 };
    byPath.set(path, node);
    if (slash >= 0) nodeFor(path.slice(0, slash)).children.push(node);
    return node;
  };

  for (const note of Object.values(state.notes)) {
    if (note.trashed) continue;
    for (const tag of new Set(note.tags)) {
      const path = tag
        .split("/")
        .map((segment) => segment.trim())
        .filter(Boolean)
        .join("/");
      if (!path) continue;
      nodeFor(path).notes.push(note);
    }
  }

  /** 自底向上：先算 total（子标签的排序要用它），再排子标签与笔记。 */
  const finish = (node: TagTreeNode): number => {
    let total = node.notes.length;
    for (const child of node.children) total += finish(child);
    node.total = total;
    node.notes = sortNotes(node.notes, sort);
    node.children.sort((a, b) => b.total - a.total || a.name.localeCompare(b.name, "zh-Hans-CN"));
    return total;
  };

  const roots = [...byPath.values()].filter((node) => !node.path.includes("/"));
  for (const root of roots) finish(root);
  roots.sort((a, b) => b.total - a.total || a.name.localeCompare(b.name, "zh-Hans-CN"));
  return roots;
}

/** 一次搜索最多要多少条。 */
const SEARCH_LIMIT = 80;

export interface SearchHit {
  note: Note;
  score: number;
  snippet: string;
}

/** 命中的笔记，按相关度排好、截到 `limit` 条。不带摘要：生成摘要要把正文再去一遍标记，只在要显示时才做。 */
function rankNotes(query: string, limit: number): { note: Note; score: number; position: number }[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const state = libraryStore.get();
  const terms = q.split(/\s+/).filter(Boolean);
  const raw: { note: Note; score: number; position: number }[] = [];

  for (const note of Object.values(state.notes)) {
    const title = note.title.toLowerCase();
    const tags = note.tags.join(" ").toLowerCase();
    const body = searchTextOf(note);
    let score = 0;
    let matchedAll = true;
    let position = -1;

    for (const term of terms) {
      const inTitle = title.indexOf(term);
      const inTags = tags.indexOf(term);
      const inBody = body.indexOf(term);
      if (inTitle < 0 && inTags < 0 && inBody < 0) {
        matchedAll = false;
        break;
      }
      if (inTitle >= 0) score += 60 - Math.min(30, inTitle);
      else if (inTags >= 0) score += 34;
      if (inBody >= 0) {
        score += 16;
        if (position < 0 || inBody < position) position = inBody;
      }
    }
    if (!matchedAll) continue;
    score += Math.max(0, 8 - Math.floor((Date.now() - note.updatedAt) / 86_400_000));
    raw.push({ note, score, position });
  }
  return raw.sort((a, b) => b.score - a.score || b.note.updatedAt - a.note.updatedAt).slice(0, limit);
}

export function searchNotes(query: string, options: { limit?: number; sort?: SortKey } = {}): SearchHit[] {
  const { limit = SEARCH_LIMIT, sort = "updated" } = options;
  const buildSnippet = (note: Note, position: number): string => {
    const text = snippetTextOf(note);
    if (!text) return "";
    if (position < 0) return text.slice(0, 96);
    const start = Math.max(0, position - 34);
    const end = Math.min(text.length, position + 82);
    return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
  };

  const hits = rankNotes(query, limit).map((entry) => ({ note: entry.note, score: entry.score, snippet: buildSnippet(entry.note, entry.position) }));
  return sort === "updated" ? hits : hits.sort((a, b) => a.note.title.localeCompare(b.note.title, "zh-Hans-CN"));
}

export function notesArray(state: LibraryState = libraryStore.get()): Note[] {
  return Object.values(state.notes);
}

export interface FolderSearchHit {
  folder: Folder;
  /** 工作区相对路径（含自身名字），给次行展示。 */
  path: string;
  /** 文件夹里（含子树）的笔记数，给次行展示。 */
  notes: number;
}

/**
 * 按**文件夹名**搜索（0.4.0 用户建议）。与 `searchNotes` 同一套打分习惯：
 * 名字里命中比路径里命中高分，越靠前越高分；多关键词是 AND。
 * 只有一个调用方（侧栏搜索页），上限给小值就够 —— 文件夹本来就少。
 */
export function searchFolders(query: string, options: { limit?: number } = {}): FolderSearchHit[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const limit = options.limit ?? 12;
  const state = libraryStore.get();
  const terms = q.split(/\s+/).filter(Boolean);
  const raw: { folder: Folder; score: number }[] = [];

  for (const folder of Object.values(state.folders)) {
    const name = folder.name.toLowerCase();
    const path = folderPathLabel(folder.id, state.folders).toLowerCase();
    let score = 0;
    let matchedAll = true;
    for (const term of terms) {
      const inName = name.indexOf(term);
      const inPath = path.indexOf(term);
      if (inName < 0 && inPath < 0) {
        matchedAll = false;
        break;
      }
      if (inName >= 0) score += 60 - Math.min(30, inName);
      else score += 20;
    }
    if (!matchedAll) continue;
    score += Math.max(0, 8 - Math.floor((Date.now() - folder.updatedAt) / 86_400_000));
    raw.push({ folder, score });
  }

  return raw
    .sort((a, b) => b.score - a.score || a.folder.name.localeCompare(b.folder.name, "zh-Hans-CN"))
    .slice(0, limit)
    .map((entry) => ({
      folder: entry.folder,
      path: folderPathLabel(entry.folder.id, state.folders),
      notes: folderStats(state, entry.folder.id).notes,
    }));
}

/**
 * 过滤（搜索 / 筛选）时**文件树里可见的东西**：命中的笔记 + 要显示的目录。
 *
 * 为什么是「集合」而不是「另一套搜索结果组件」：用户原话「直接使用原来的那一份加个筛选就行了」——
 * 侧栏只应该有一棵树（`TreeBody`/`FolderBranch`），过滤只是给它一个可见集合：
 * 命中的笔记照常渲染在**它们真实的目录层级**里，目录行仍是树上那一行（真 caret、能展开能收缩）。
 *
 * 两类命中都收进来：
 *   - 正文/标题/标签命中（`searchNotes`）→ 笔记 + 它的**祖先目录链**（`folderPath`）；
 *   - **文件夹名命中**（`searchFolders`）→ 那个目录 + 它的直接笔记（搜「操作系统」时想看的是
 *     那个目录里的东西，而不是「没有找到」）。
 *
 * 返回 `null` = 没有查询词（调用方据此渲染未过滤的整棵树）。
 */
export function treeFilterFor(query: string): { notes: Set<Id>; folders: Set<Id> } | null {
  const text = query.trim();
  if (!text) return null;
  const state = libraryStore.get();
  const notes = new Set<Id>();
  const folders = new Set<Id>();

  for (const hit of rankNotes(text, SEARCH_LIMIT)) {
    notes.add(hit.note.id);
    if (!hit.note.folderId) continue;
    for (const folder of folderPath(hit.note.folderId, state.folders)) folders.add(folder.id);
  }
  for (const hit of searchFolders(text)) {
    for (const folder of folderPath(hit.folder.id, state.folders)) folders.add(folder.id);
    for (const note of Object.values(state.notes)) {
      if (note.folderId === hit.folder.id) notes.add(note.id);
    }
  }
  return { notes, folders };
}

/* ----------------------------------------------------------------- snapshots */

/**
 * Reserve a file name before writing it. The session-level set covers two
 * clicks inside the same millisecond; the `exists()` loop in `writeSnapshot`
 * covers a name an earlier session (or another process) already took.
 */
function reserveSnapshotName(noteId: Id, reason: SnapshotReason): string {
  const used = snapshotNames.get(noteId) ?? new Set<string>();
  snapshotNames.set(noteId, used);
  const name = snapshotFileName(noteId, reason, used);
  used.add(name);
  if (used.size > SNAPSHOT_NAME_MEMORY) {
    used.clear();
    used.add(name);
  }
  return name;
}

/** `false` means nothing reached the disk, so the caller can retry later (D22). */
async function writeSnapshot(
  noteId: Id,
  content: string,
  reason: SnapshotReason,
  options: { quiet?: boolean } = {},
): Promise<boolean> {
  const target = backend;
  if (!target) return false;
  const dir = joinPath(HISTORY_DIR, noteId);
  let file = joinPath(dir, reserveSnapshotName(noteId, reason));
  try {
    let guard = 0;
    while (await target.exists(file)) {
      file = joinPath(dir, reserveSnapshotName(noteId, reason));
      guard += 1;
      if (guard > 20) break;
    }
    await target.writeText(file, content);
    await pruneSnapshotFiles(target, noteId);
    return true;
  } catch (error) {
    // One toast per failing streak beats one per keystroke; the failure stays
    // visible in the console either way (D22).
    if (options.quiet) console.warn("[opennote] 快照仍未能写入", noteId, error);
    else reportError(error, "记录历史版本失败");
    return false;
  }
}

/**
 * Auto snapshots are throttled per note, but the throttle may only start once a
 * snapshot is really on disk: a failed write used to block retries for three
 * minutes, and the table used to survive a notebook switch, where the same note
 * path means a different note (D22).
 */
function maybeSnapshot(previous: Note, next: Note): void {
  const ui = getUi();
  if (!ui.snapshots || !backend) return;
  if (previous.content.trim() === next.content.trim()) return;
  const noteId = next.id;
  const failing = snapshotFailures.has(noteId);
  if (!failing && Date.now() - (lastSnapshotAt.get(noteId) ?? 0) < SNAPSHOT_INTERVAL) return;
  const work = writeSnapshot(noteId, previous.content, "auto", { quiet: failing })
    .then((ok) => {
      if (ok) {
        lastSnapshotAt.set(noteId, Date.now());
        snapshotFailures.delete(noteId);
      } else {
        snapshotFailures.add(noteId);
      }
    })
    .catch(() => undefined);
  pendingSnapshots.add(work);
  void work.then(() => pendingSnapshots.delete(work));
}

/** 快照文件名里带着写入原因；列表和正文读取共用这一份判定。 */
function snapshotReason(name: string): SnapshotReason {
  if (name.includes("-manual")) return "manual";
  if (name.includes("-restore")) return "restore";
  if (name.includes("-before-disk")) return "before-disk";
  if (name.includes("-conflict")) return "conflict";
  return "auto";
}

/**
 * 只读快照目录元数据，**不读取任何正文**。
 *
 * 状态栏和切换笔记只需要数量和列表；正文由用户选中某一项时再读（见
 * `readSnapshotContent`）。一篇 1 MB 的笔记最多 60 份历史，旧实现会在每次切换
 * 笔记时把几十 MB 正文全部读进内存。
 */
export async function listSnapshotMeta(noteId: Id): Promise<SnapshotMeta[]> {
  const target = backend;
  if (!target) return [];
  const dir = joinPath(HISTORY_DIR, noteId);
  let entries;
  try {
    entries = await listOptionalDirectory(target, dir);
  } catch (error) {
    reportError(error, "读取历史版本失败");
    return [];
  }
  const snapshots: SnapshotMeta[] = [];
  for (const entry of entries) {
    if (entry.kind !== "file") continue;
    const path = joinPath(dir, entry.name);
    snapshots.push({
      id: path,
      noteId,
      title: "",
      createdAt: entry.mtimeMs || Date.now(),
      reason: snapshotReason(entry.name),
      size: entry.size,
    });
  }
  return snapshots.sort((a, b) => b.createdAt - a.createdAt);
}

/** 读取单份快照正文；文件已不存在时返回 `null`，后端错误照常向上抛。 */
export async function readSnapshotContent(snapshot: SnapshotMeta): Promise<string | null> {
  const target = backend;
  if (!target) return null;
  return (await readOptionalText(target, snapshot.id)) ?? null;
}

export async function takeManualSnapshot(noteId: Id): Promise<void> {
  const note = libraryStore.get().notes[noteId];
  if (!note) return;
  const ok = await writeSnapshot(noteId, note.content, "manual");
  // The three-minute throttle starts after the file exists, not before (D22).
  if (ok) {
    lastSnapshotAt.set(noteId, Date.now());
    snapshotFailures.delete(noteId);
  } else {
    snapshotFailures.add(noteId);
  }
}

export async function restoreSnapshot(snapshot: Snapshot): Promise<void> {
  const note = libraryStore.get().notes[snapshot.noteId];
  if (!note) return;
  await writeSnapshot(note.id, note.content, "restore");
  updateNoteContent(note.id, snapshot.content, { immediate: true });
}

/* ------------------------------------------------------- images & uploads */

/**
 * Persist an image next to the note and return the markdown-ready relative path.
 *
 * 第三参是**最终笔记路径**（`归档/foo 2.md`），不是笔记所在目录 —— 引用要按**笔记所在目录**
 * 到共享附件目录的层数现算（`relativeAssetRef`：`归档/foo 2.md` + `.assets/x.png`
 * → `../.assets/x.png`）。旧数据不迁移：老笔记的图仍在 `<笔记名>.assets/` 或公共
 * `<目录>/assets/` 里，正文照旧引用，照样能读。
 *
 * 去重语义与剪藏落点 `allocateAssetPath`（`src/lib/clip/landing.ts`）**逐条一致**：
 * 1. `.assets/<内容 uuid>.<ext>` 不存在 → 写它；
 * 2. 已存在 + **字节相同** → **复用**（不写、不改 mtime），返回同一个路径 ——
 *    「同一张图连粘两次只留一个文件」；
 * 3. 已存在 + 字节不同 → 按 `-2`、`-3`… 让位（**绝不静默覆盖**）。
 *
 * 为什么不能再用 `uniquePath`：它只认**文件名清单**、从不比对字节，于是第二次粘贴同一张图时
 * `assetFinalName` 明明算出了同一个 uuid，却被推成 `X 2.png`（` 2` 带空格 ⇒ 引用还得退化成
 * `<…>` 角括号形式）。序号形态统一成 `-2` 的理由见 `allocateAssetPath`（空格会截断链接目标）。
 */
export async function saveImage(
  blob: Blob,
  suggestedName: string,
  notePath: string,
): Promise<{ path: string; markdown: string }> {
  /*
   * 守卫：第三参必须是**笔记文件路径**，不是笔记所在目录。
   *
   * 为什么需要它：这两个参数的**类型都是 `string`**，TypeScript 一个字都拦不住 ——
   * 附件引用是按笔记**所在目录**算前缀的，传目录进来会算出少一层的前缀，编译通过、
   * 类型检查通过、单测也可能照样绿，只有用户会发现图片是裂图。
   * 这类「静默接错来源」正是本轮 P0 的根因形态（`body: payload.body` 那次）。
   * 所以把一个**语义**约束写成一条**运行期**断言：错了就大声报，绝不猜。
   */
  if (!isMarkdownPath(notePath)) {
    throw new Error(`saveImage 的第三参必须是笔记路径（如 归档/foo.md），收到的是「${notePath || "(空)"}」`);
  }
  const path = await saveImageAsset(blob, suggestedName);
  // 引用从**笔记所在目录**算到附件路径（`relativeAssetRef`，唯一产地），不在这里手拼一层前缀：
  // 笔记嵌在 `操作系统/产品/` 里就该是 `../../.assets/x.png`，少一层就是裂图。
  // 目标串再过一次 `markdownRef`：路径带空格时写成 `<…>`，否则会被**空格截断**、图片不渲染。
  return { path, markdown: markdownRef(relativeAssetRef(notePath, path)) };
}

/**
 * 把一张图写进共享附件目录，返回**工作区根相对路径**（`.assets/<uuid>.png`）。
 * `saveImage` 的落盘那一半；画布拖入图片也走这里 —— 画布的 file 卡存的正是这种
 * 根相对路径，不需要按笔记目录换算引用。永久删除时 `sharedAssetFilesIn` 认得
 * 画布 JSON 里的 `".assets/…"`，所以画布引用的图不会被别的笔记的清算误删。
 */
export async function saveImageAsset(blob: Blob, suggestedName: string): Promise<string> {
  const target = requireBackend();
  const dir = assetsDirFor();
  /*
   * 粘贴/拖进来的图与剪藏落盘的图**同一套命名规则**（`assetFinalName`，唯一产地）：
   * `<内容派生的 uuid>.<ext>`。0.4.0 用户原话「复制过来的默认路径不对，默认为 …uuid 命名即可」——
   * 名字里不再出现原始文件名（截图会叫 `图片-1738…png`、网页图会带一长串 URL 片段）。
   */
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const candidate = joinPath(dir, await assetFinalName(bytes, suggestedName));
  const path = await reuseOrDedupe(target, candidate, bytes);
  if (!(await target.exists(path))) await target.writeBytes(path, bytes);
  return path;
}

/**
 * `candidate` 能用就用它，否则让位成 `-2`、`-3`…（上限与剪藏路径的 `allocateAssetPath` 相同）。
 *
 * 判据是**字节**，不是「文件在不在」：
 * - 不存在 → `candidate`（调用方随后写它）；
 * - 存在且字节相同 → `candidate`（调用方**不**重写：复用不产生新文件、不动 mtime）；
 * - 存在且字节不同 → 第一个可用的 `-N`（绝不覆盖别人的图）。
 */
async function reuseOrDedupe(target: FileSystemBackend, candidate: string, bytes: Uint8Array): Promise<string> {
  const existing = await target.readBytes(candidate).catch(() => null);
  if (existing === null || sameBytes(existing, bytes)) return candidate;
  for (let index = 2; index <= 52; index += 1) {
    const next = dedupePath(candidate, index);
    if (await target.exists(next)) continue;
    return next;
  }
  throw new Error(`附件目录里同名文件太多，放弃去重：${candidate}`);
}

/** `foo/a1b2-x.png` + 3 → `foo/a1b2-x-3.png`（扩展名之前插序号，与剪藏路径同一形态）。 */
function dedupePath(candidate: string, index: number): string {
  const ext = extName(candidate);
  return ext ? `${candidate.slice(0, candidate.length - ext.length)}-${index}${ext}` : `${candidate}-${index}`;
}


/* ------------------------------------------------------------------ bootstrap */

/** Seed a brand-new workspace with the welcome note (awaits the disk write). */
export async function seedWelcome(content: string, title = "欢迎来到 Opennote"): Promise<Note> {
  const note = createNote({ folderId: null, content, title });
  await flushNote(note.id);
  return note;
}
