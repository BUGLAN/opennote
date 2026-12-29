/**
 * App ↔ 同步的装配层。
 *
 * ## 它是唯一同时认识「两边」的地方
 *
 * `App.tsx` 只需要认识这一个模块：
 *
 * ```tsx
 * // 工作区打开/关闭时：
 * openWorkspaceSync(record, backend)   // 或 closeWorkspaceSync()
 * // 本地写盘后（library 的 onLocalFlush 已经接好）自动去抖推送；
 * // 状态栏：
 * const ui = useStore(syncUiStore);
 * syncStatusBarInfo(ui, hasWorkspace)
 * // 对话框：
 * <SyncDialog … />
 * ```
 *
 * 账号与凭据（`account.ts`）、绑定竞态（`binding.ts`）、attach（`attach.ts`）、
 * 账本落盘（`state.ts`）各自只做一件事；这里把它们拼起来，并持有**进程级**的状态：
 * 当前绑定的 backend / 账本 / 会话。登录、退出、解锁都会让它重新接上（`onAccountChange`）。
 *
 * ## 只同步当前打开的笔记本
 *
 * 每个笔记本自己的 `record.sync` 记着「开没开、对应云端哪个笔记本」。设置页里打开一个
 * 还没对上云端的笔记本时只记下 `enabled + 服务器`，`notebookId` 留空 —— 等它被打开时
 * 在这里按名字配对（云端有同名的就合并，没有就新建），配好写回 `record.sync`。
 */

import { createStore } from "../lib/store";
import type { FileSystemBackend } from "../fs/types";
import type { WorkspaceRecord } from "../data/workspaces";
import { desktopSyncBridge } from "./http";
import { attachWorkspaceSync, type AttachResult, type AttachSkipReason } from "./attach";
import { deriveNotebookKey } from "./accountKey";
import { derivePathMapKey } from "./crypto";
import { createRemoteNotebook, currentCredentials, currentEncRoot, devicePlatform, loadAccount, onAccountChange, remoteNotebooks, reportSessionProblem } from "./account";
import { answerTabs, askLockHolder, onTabMessage, postToTabs, supportsTabMessages, syncLockKey, tryAcquireSyncLock, waitForSyncLock, type HeldSyncLock, type TabRequest } from "./tabLock";
import type { NotebookSummary } from "../../shared/contract";
import { createSyncLedger, isSameRemote, readSyncLedger, writeSyncLedger, type DeletionDecision, type DeletionSide, type PendingDeletion, type SyncLedger } from "./state";
import { decideDeletions, undecidedDeletions } from "./deletionGuard";
import { createLedgerWriteQueue, type LedgerWriteQueue } from "./ledgerWriter";
import { PROTOCOL_VERSION } from "./contract";
import { entryFromResult, failureEntry, recordSyncHistory } from "./history";
import { createHashCache, HASH_CACHE_FILE, readHashCache, writeHashCache, type HashCache } from "./hashCache";
import { boundToOtherAccount } from "./notebookGone";
import { resolveCursorStore } from "./cursor";
import { createDesktopEventStream, supportsDesktopStream } from "./desktopStream";
import type { EventStreamLike } from "./stream";
import { createWorkspaceSyncBinding, type BindingPhase } from "./binding";
import { createDefaultIgnoreRules, createIgnoreRules, GITIGNORE_FILE, GitignoreReadError, readGitignoreText, shouldSkipEntry } from "./ignore";
import { onWorkspaceWrite } from "../fs/writeLog";
import { normalizePath } from "../fs/paths";
import { setUnsavedEditKeeper, type KeepOutcome, type UnsavedEdit } from "./mode";
import { keepUnsavedEdit } from "./unsavedEdit";
import { LEDGER_SEALED_CODE, type SyncStatus } from "./runner";
/* `syncStatusBarInfo` 已移到 `statusBar.ts`（纯函数，可单独测），这里只转发。 */
import { normalizeSyncConfig, updateWorkspaceSync, workspaceDisplayName, type WorkspaceSyncConfig } from "../data/workspaces";
import type { ItemFailure } from "./itemFailures";
import type { SyncOnceResult } from "./engine";
import type { SyncSession } from "./session";
import { previewConflict as readConflictPreview, resolveConflictWithLocal, resolveConflictWithRemote, type ConflictPreview, type ResolutionOutcome } from "./resolution";

/* ============================================================================
   UI 状态（React 经 `useStore(syncUiStore)` 订阅）
   ============================================================================ */

export interface LastSyncSummary {
  at: number;
  pushed: number;
  pulled: number;
  deleted: number;
  remoteDeleted: number;
  conflicts: { path: string; kind: string }[];
  unknownDids: number;
  /**
   * 因远端树没取全而**挂起**的删除条数。
   *
   * 这个数字必须露出来：挂起意味着「远端说它没了，但我们不敢删」，
   * 用户不看到它就只会觉得「我删掉的笔记又回来了」。
   */
  suspendedDeletes: number;
  /** 远端树**仍然没取全**（翻页到头也没拿到完整树）。正常应为 `false`。 */
  treeTruncated: boolean;
  /**
   * 这一轮**本地扫描**没扫全（有目录读不到）⇒ 推送侧的删除推断被挂起（H3）。
   *
   * 与 `treeTruncated` 对称：一个是远端列表不全，一个是本机列表不全。
   */
  scanIncomplete?: boolean;
  /** 因本地扫描不完整而挂起的**推送删除**条数。 */
  suspendedPushDeletes?: number;
  /** 服务端拒收（空间满了 / 单个文件太大）、这一轮没上传的文件。 */
  rejected?: { path: string; reason: "quota" | "too-large"; message: string }[];
  /** 这一轮没同步成的单个文件（见 `itemFailures.ts`）。 */
  failures?: ItemFailure[];
}

export interface SyncUiState {
  phase: BindingPhase;
  /** `skipped` 时的原因（对话框据此解释「为什么没同步」）。 */
  reason: AttachSkipReason | null;
  /** 因为根 `.gitignore` 停下时的具体错误（第几行 / 读文件报的错）；别的情况没有。 */
  message?: string | null;
  status: SyncStatus | null;
  /** 最近一次成功同步的概要；null = 本次会话还没同步过。 */
  last: LastSyncSummary | null;
  /** 删除保护拦下、等用户决定的删除（来源是账本，所以重开应用也还在）。 */
  pendingDeletions?: PendingDeletion[];
  /**
   * 诊断日志（最近的若干行，**只进「诊断」折叠区**）。
   *
   * 日志是排查用的，不占用「出问题了」的位置：要用户看见的失败一律走 `status`
   * （接入失败见 `binding.ts`，账本写不进磁盘见 `publishStatus`）。
   */
  logs: string[];
}

export const syncUiStore = createStore<SyncUiState>({
  phase: "idle",
  reason: null,
  status: null,
  last: null,
  logs: [],
});

export { syncStatusBarInfo } from "./statusBar";
export type { SyncBarInfo, SyncBarTone } from "./statusBar";

/* ============================================================================
   模块状态与内部工具
   ============================================================================ */

/**
 * 增量同步的游标（`/v1/changes?since=`）。**每设备一份**，不进笔记本目录 ——
 * 理由见 `cursor.ts` 模块头（跟着目录走会让另一台设备静默漏变更）。
 */
const cursorStore = resolveCursorStore();

let binding = createWorkspaceSyncBinding({ attach: () => attachCurrent(), onStatus: onAttachStatus, onPhase: onBindingPhase, log: onBindingLog });
let currentRecord: WorkspaceRecord | null = null;
let currentBackend: FileSystemBackend | null = null;
/** 当前接上的会话（冲突裁决与「保存后去抖」都要用它）。 */
let activeSession: SyncSession | null = null;
/** 当前会话的账本写盘链；关闭 / 换工作区时封口并 flush，避免旧写覆盖新账本。 */
let activeLedgerWrites: LedgerWriteQueue | null = null;
/** 上一次关闭时还没结束的账本写盘；下一次 attach 先等它落完。 */
let pendingLedgerFlush: Promise<void> = Promise.resolve();
/** 每次 attach（与关工作区）+1：只有最新那次 attach 的结果才能接管 `activeSession`。 */
let attachToken = 0;
/**
 * ★ 会话的回调碰界面（`syncUiStore`、库层刷新、账号状态）**只许经过它**：
 * `const ui = forCurrentSession(token)`，再把要执行的那一段包成 `ui((…) => …)`。
 * 会话已经不是当前会话时那一段不执行。
 *
 * 为什么要它：切走笔记本时进行中的那一轮不会中断，它的状态、冲突清单、落地路径会在新笔记本
 * 打开之后才回来，直接写 store 就显示成了新笔记本的。
 *
 * 只包「碰界面」的部分。账本落盘、按 `notebookId` 记的同步历史属于会话自己，切走了也要做，写在外面。
 */
function forCurrentSession(token: number) {
  return <Args extends unknown[], Result>(run: (...args: Args) => Result) =>
    (...args: Args): Result | undefined => (token === attachToken ? run(...args) : undefined);
}
/** 「有字节落盘」的订阅退订句柄（见 `subscribeWorkspaceWrites`）。 */
let writeUnsubscribed: (() => void) | null = null;
/**
 * 账本「心跳式落盘」的间隔（毫秒）。
 *
 * 为什么不是「每篇都写」：账本是整份 JSON（几百条时已 100+ KB），
 * 每篇写一次 = 每 200ms 一次全量写盘，纯浪费。
 * 为什么不是「只在整轮成功时写」：见 `onProgress` 的说明 —— 一轮几分钟，
 * 中途失败就全丢。2 秒是「丢失窗口」与「写盘次数」的折中。
 */
const LEDGER_HEARTBEAT_MS = 2000;

let libraryModule: Promise<typeof import("../data/library")> | null = null;
/** 库层。不能静态 import：它反过来依赖 `mode.ts`，而且只有真要刷新界面时才用得到。 */
function loadLibrary(): Promise<typeof import("../data/library")> {
  libraryModule ??= import("../data/library");
  return libraryModule;
}

/**
 * 服务端核实过「不存在」的云端笔记本（`服务器|笔记本 id`）：再打开同步时不沿用这个 id。
 * 只在内存里 —— 重启后第一轮同步会重新核实。
 */
const goneNotebooks = new Set<string>();
const goneKey = (config: { baseUrl: string; notebookId: string }): string => `${config.baseUrl}|${config.notebookId}`;

/**
 * 云端笔记本不在了：停掉会话（实时流、去抖、重试），界面停在 `notebook-gone`，等用户决定。
 * 锁留着：别的标签页接手也只会撞上同一件事。
 */
function haltForGoneNotebook(): void {
  if (currentRecord) goneNotebooks.add(goneKey(normalizeSyncConfig(currentRecord.sync)));
  activeSession = null;
  binding.stop();
  clearRoundSummary();
}

/** 上一个云端笔记本留下的概要、待处理冲突、待确认删除：它不再同步了，这些清单既不成立也处理不了。 */
function clearRoundSummary(): void {
  syncUiStore.set((prev) => ({ ...prev, last: null, pendingDeletions: [] }));
}

/** 会话（或接入过程）自己报的状态，还没叠上账本写盘失败。 */
let sessionStatus: SyncStatus | null = null;
/** 最近一次账本写盘失败的说明；写成功 / 换会话时清掉。 */
let ledgerFailure: { message: string; /** 已经记进「最近同步」。 */ recorded: boolean } | null = null;

/**
 * 界面看到的状态 = 会话状态叠上账本写盘失败。
 *
 * 只盖住 `idle`：同步本身成功而账本没存下来时，「已同步」是错的（重启后会整库重来）；
 * 正在同步、离线、需要登录这些状态各有更要紧的话要说。
 */
function publishStatus(): void {
  let status = sessionStatus;
  if (ledgerFailure !== null && status?.phase === "idle") {
    status = { phase: "error", error: ledgerFailure.message, code: "ledger-write", lastSyncedAt: status.lastSyncedAt };
    if (!ledgerFailure.recorded) {
      ledgerFailure.recorded = true;
      recordCurrentFailure(status);
    }
  }
  syncUiStore.set((prev) => ({ ...prev, status }));
}

/** 换会话 / 关笔记本 / 这次没接上：上一份状态不再成立。 */
function clearStatus(): void {
  sessionStatus = null;
  ledgerFailure = null;
  publishStatus();
}

const ledgerFailureText = (message: string): string => `同步记录没存下来：${message}`;

function onLedgerWriteFailed(message: string): void {
  ledgerFailure = { message: ledgerFailureText(message), recorded: false };
  publishStatus();
}

function onLedgerWritten(): void {
  if (ledgerFailure === null) return;
  ledgerFailure = null;
  publishStatus();
  // 账本存不下来时那一轮可能已经停在出错上（推送、写本机之前要先存账本），能存了就补跑一轮。
  if (sessionStatus?.phase === "error") void activeSession?.runner.request("retry");
}

/** 绑定层报的状态：接入失败，或刚接上时的初始状态。会话自己的状态由它的 `onStatus` 报（见 `attachCurrentInner`）。 */
function onAttachStatus(status: SyncStatus): void {
  onBindingStatus(status);
  recordCurrentFailure(status);
}

/** 记进当前笔记本的「最近同步」。会话自己的失败按会话的 `notebookId` 记，不走这里。 */
function recordCurrentFailure(status: SyncStatus): void {
  if (currentRecord) recordFailure(normalizeSyncConfig(currentRecord.sync).notebookId, status);
}

function onBindingStatus(status: SyncStatus): void {
  sessionStatus = status;
  publishStatus();
  // 服务端说这台设备的登录失效了 / 账号停了：账号状态上也要标出来（设置页据此给「重新登录」）。
  if (status.phase === "signed-out") reportSessionProblem("signed-out");
  if (status.phase === "disabled") reportSessionProblem("disabled");
  if (status.phase === "notebook-gone") haltForGoneNotebook();
}

function onBindingPhase(phase: BindingPhase): void {
  // 跳过 = 没有会话在跑，原因由 `reason` 说；之前那次的失败不能还挂着。
  if (phase === "skipped") clearStatus();
  syncUiStore.set((prev) => ({
    ...prev,
    phase,
    reason: phase === "skipped" ? binding.reason() : null,
    message: phase === "skipped" ? (gitignoreProblem?.message ?? null) : null,
  }));
}

function onBindingLog(line: string): void {
  // 绑定层只把「真的意外」打到这里；可预期的跳过走 reason。
  syncUiStore.set((prev) => ({
    ...prev,
    // 只进诊断区：日志不是错误（见 `logs` 的说明）。
    logs: [...prev.logs, line.replace(/^\[(binding|sync|stream)\] /, "")].slice(-40),
  }));
}

/**
 * 还没对上云端的笔记本（`notebookId` 为空）：按名字配对，没有就新建。配好写回 `record.sync`。
 *
 * 按名字是原型定的规则：两台设备上叫同一个名字的笔记本就是同一个；同名的加密方式以云端为准
 * （云端已经有密文了，本机不能把它当明文推）。
 */
async function resolveRemoteNotebook(
  record: WorkspaceRecord,
  config: WorkspaceSyncConfig,
  log: (line: string) => void,
  /** 已经查过同名笔记本时传进来（`rebindWorkspace` 要先问用户），不再查第二次。 */
  known?: NotebookSummary | null,
): Promise<WorkspaceSyncConfig> {
  if (config.notebookId !== "") return config;
  const name = workspaceDisplayName(record);
  const existing = known === undefined ? await findSameNameNotebook(name) : known;
  const notebook = existing ?? (await createRemoteNotebook({ name, cryptoMode: config.cryptoMode }));
  const resolved: WorkspaceSyncConfig = { ...config, notebookId: notebook.notebookId, cryptoMode: notebook.cryptoMode };
  log(`[sync] 「${name}」${existing ? "对上了云端的同名笔记本" : "在云端新建了笔记本"}（${notebook.notebookId}）`);
  updateWorkspaceSync(record.id, resolved);
  return resolved;
}

async function findSameNameNotebook(name: string): Promise<NotebookSummary | null> {
  return (await remoteNotebooks()).find((notebook) => notebook.name === name && notebook.role !== "viewer") ?? null;
}

/** 账本：盘上有且远端信息一致就复用（`reused`）；换了笔记本/地址/模式 ⇒ 新账本（旧文件会被覆盖）。 */
async function loadLedger(backend: FileSystemBackend, record: WorkspaceRecord, log: (line: string) => void): Promise<{ ledger: SyncLedger; reused: boolean }> {
  const config = normalizeSyncConfig(record.sync);
  const existing = await readSyncLedger(backend).catch(() => null);
  /*
   * ★ 用 `isSameRemote()` 比较，**不是逐字比字符串**：`http://host:8787/` 与
   * `http://host:8787` 是同一个服务。逐字比会判成「换了服务器」⇒ 丢掉账本 ⇒
   * 每次打开应用全量重推（真机事故：880 篇、每次 2~3 分钟，远端文档被反复改写）。
   */
  if (existing && isSameRemote(existing.remote, config)) {
    /*
     * 旧客户端建账本时把 `protocolVersion` 写死成了 1（服务端早就是 2）。只是记录，不参与判定，
     * 所以不重建账本，原地改正即可（同步完照常落盘）。
     */
    if (existing.remote.protocolVersion !== PROTOCOL_VERSION) existing.remote.protocolVersion = PROTOCOL_VERSION;
    return { ledger: existing, reused: true };
  }
  /*
   * 丢掉账本意味着**下一轮会把整个库重推一遍**（几百篇 = 几分钟）。这件事必须留一行日志：
   * 它是「为什么又全量了」的唯一线索，而且它在这里**只发生一次**（重建之后身份就对上了）。
   */
  if (existing) {
    log(
      `[sync] 账本与当前配置不一致（账本 ${existing.remote.baseUrl} / ${existing.remote.notebookId}，当前 ${config.baseUrl} / ${config.notebookId}），重建账本`,
    );
  }
  const ledger = createSyncLedger({
    baseUrl: config.baseUrl,
    notebookId: config.notebookId,
    cryptoMode: config.cryptoMode,
    // 本客户端说的协议版本（`shared/contract.ts`，与服务端同一份常量）。以前写死成 1。
    protocolVersion: PROTOCOL_VERSION,
  });
  return { ledger, reused: false };
}

/**
 * 哈希缓存：读不到（第一次同步 / 文件坏了 / 换了加密模式）就新建一份空的，这一轮把每个文件读一遍。
 *
 * 账本是新建的（换了云端笔记本）⇒ 旧缓存也不能用，盘上那份一并清空：加密笔记本的内容标识是用
 * **这个笔记本**的密钥算的，沿用旧值会把错的标识推上去，别的设备从此每篇都报冲突。
 */
async function loadHashCache(backend: FileSystemBackend, cryptoMode: "none" | "user-key", ledgerReused: boolean): Promise<HashCache> {
  if (ledgerReused) return (await readHashCache(backend, cryptoMode)) ?? createHashCache(cryptoMode);
  const fresh = createHashCache(cryptoMode);
  if (await backend.exists(HASH_CACHE_FILE)) await writeHashCache(backend, fresh);
  return fresh;
}

/**
 * 冲突清单 = **账本里还挂着的 `pendingConflict`** ∪ 本次结果（按路径去重，本次结果优先）。
 *
 * 为什么不只看本次结果：冲突要一直列到用户裁决为止（H1）。引擎每轮会把账本里挂着的
 * 冲突并进 `result.conflicts`，但这里再从账本兜一遍 —— 清单的来源就是账本本身，
 * 不依赖引擎某一条分支有没有记得把它报出来。
 */
function collectConflicts(ledger: SyncLedger, result: SyncOnceResult): { path: string; kind: string }[] {
  const byPath = new Map<string, string>();
  for (const item of [...result.conflicts, ...result.pushConflicts]) {
    if (!byPath.has(item.path)) byPath.set(item.path, item.kind);
  }
  for (const { path, kind } of ledgerConflicts(ledger)) {
    if (!byPath.has(path)) byPath.set(path, kind);
  }
  return [...byPath].map(([path, kind]) => ({ path, kind }));
}

/** 账本里还没裁决的冲突。 */
function ledgerConflicts(ledger: SyncLedger): { path: string; kind: string }[] {
  return Object.entries(ledger.files).flatMap(([path, file]) =>
    file.pendingConflict === undefined ? [] : [{ path, kind: file.pendingConflict.kind }],
  );
}

/**
 * 库层发现「编辑器里有没落盘的字、磁盘上却是别的版本」时调到这里（`mode.ts` 登记）。
 * 记完立刻更新界面：停笔之后的那一轮同步也会报出它，但断网时等不到那一轮。
 */
async function keepUnsaved(edit: UnsavedEdit): Promise<KeepOutcome> {
  // 正在（重新）接上：等它有结论再说，这时候谁来记冲突还没定。
  if (activeSession === null && lockWait === null) await attaching;
  if (activeSession === null && lockWait !== null) return keepUnsavedThroughHolder(edit, lockWait);
  const session = activeSession;
  const ledgerWrites = activeLedgerWrites;
  if (session === null || ledgerWrites === null) return "disk-wins";
  if (session.runner.status().phase === "syncing") {
    // 要等这一轮跑完（首次同步可能几分钟），期间这些字只在内存里：先留一份在历史，关掉窗口也不丢。
    const waiting = await edit.compare();
    if (waiting !== null) await edit.backup(waiting.content);
  }
  return session.runner.exclusive(async () => {
    // 排队期间会话被换掉了：旧账本已经封口，写不进去的冲突不能算记下了。
    if (activeSession !== session) return "disk-wins";
    let outcome: KeepOutcome;
    try {
      outcome = await keepUnsavedEdit(session, edit, { persist: () => ledgerWrites.persist(session.ledger), log: onBindingLog });
    } catch (error) {
      if (activeSession !== session) return "disk-wins"; // 同上，只是切走发生在处理到一半的时候
      throw error;
    }
    if (outcome === "kept" && activeSession === session) {
      const conflicts = ledgerConflicts(session.ledger);
      syncUiStore.set((prev) => (prev.last === null ? prev : { ...prev, last: { ...prev.last, conflicts } }));
      session.runner.noteConflicts(conflicts.length);
    }
    return outcome;
  });
}

/**
 * 失败 / 离线进「最近同步」（`history.ts`）。连续同样的失败在那边合并成一条，
 * 所以重试时每次都调到这里也不会刷屏。`notebookId` 是**会话自己的**，不是当前打开的那个。
 */
function recordFailure(notebookId: string, status: SyncStatus): void {
  if (status.phase === "offline") recordSyncHistory(notebookId, failureEntry("offline", status.error, Date.now()));
  else if (status.phase === "error") recordSyncHistory(notebookId, failureEntry("error", status.error, Date.now()));
  else if (status.phase === "signed-out") recordSyncHistory(notebookId, failureEntry("error", "这台设备的同步登录已失效，需要重新登录", Date.now()));
  else if (status.phase === "disabled") recordSyncHistory(notebookId, failureEntry("error", "同步账号已被管理员停用", Date.now()));
  else if (status.phase === "notebook-gone") recordSyncHistory(notebookId, failureEntry("error", "云端笔记本已不存在", Date.now()));
}

/**
 * 每个笔记本最近接上的那个会话（用它的账本队列代表）。键 = 本机位置 + 云端 id（`sessionKey`）。
 * 旧会话的一轮因为账本封口停下时，靠它认出「同一个笔记本的新会话已经接手」。
 */
const latestSession = new Map<string, LedgerWriteQueue>();
const sessionKey = (record: WorkspaceRecord, notebookId: string): string => `${syncLockKey(record)}|${notebookId}`;

/**
 * 一轮因为账本封口停下：同一个笔记本的新会话接手了就不记，剩下的由它接着同步；没有接手的照常记。
 *
 * 封口发生在新会话开始接上的时候，这时还不知道接不接得上（可能关了同步、退出了登录、断网），所以等它有结论再定。
 */
async function recordSealedRound(key: string, writes: LedgerWriteQueue, notebookId: string, status: SyncStatus): Promise<void> {
  let settled: Promise<void>;
  do {
    settled = attaching;
    await settled;
  } while (settled !== attaching);
  if (latestSession.get(key) === writes) recordFailure(notebookId, status);
}

/** 同步成功 = 这个云端笔记本确实在、也确实是当前账号的：撤掉「不存在」的记录，给没记账号的旧配置补上账号。 */
function confirmRemote(ledger: SyncLedger): void {
  goneNotebooks.delete(goneKey(ledger.remote));
  const credentials = currentCredentials();
  if (!currentRecord || !credentials) return;
  const config = normalizeSyncConfig(currentRecord.sync);
  if (config.accountRef !== "" || config.notebookId !== ledger.remote.notebookId) return;
  currentRecord = updateWorkspaceSync(currentRecord.id, { ...config, accountRef: credentials.accountId }) ?? currentRecord;
}

/** 每一轮成功同步：账本 + 哈希缓存落盘 + 记历史 + 概要进 UI（含冲突列表 —— 对话框从这里取）。 */
function handleSynced(
  backend: FileSystemBackend,
  ledgerWrites: LedgerWriteQueue,
  ledger: SyncLedger,
  result: SyncOnceResult,
  hashCache: HashCache | null,
  ui: ReturnType<typeof forCurrentSession>,
): void {
  ledgerWrites.enqueue(ledger);
  ui(confirmRemote)(ledger);
  /*
   * 哈希缓存与账本同一次落盘。少了它，下次启动的全部文件都要重算一遍哈希
   * （500 篇 ≈ 几秒的纯 CPU/IO，而且是在「打开笔记本」这个最不该慢的时刻）。
   */
  if (hashCache !== null) {
    void writeHashCache(backend, hashCache, { keep: Object.keys(ledger.files) }).catch(() => undefined);
  }
  const conflicts = collectConflicts(ledger, result);
  // 动了东西的一轮进「最近同步」（空跑的一轮 `entryFromResult` 返回 null，不记）。
  const entry = entryFromResult(result, conflicts.map((item) => item.path), Date.now());
  if (entry !== null) recordSyncHistory(ledger.remote.notebookId, entry);
  const showLast = ui((last: LastSyncSummary) => syncUiStore.set((prev) => ({ ...prev, last, pendingDeletions: undecidedDeletions(ledger) })));
  showLast({
    at: Date.now(),
    pushed: result.pushed,
    pulled: result.pulled,
    deleted: result.deleted,
    remoteDeleted: result.remoteDeleted,
    conflicts,
    unknownDids: result.unknownDids.length,
    suspendedDeletes: result.suspendedDeletes.length,
    treeTruncated: result.treeTruncated,
    scanIncomplete: result.scanIncomplete,
    suspendedPushDeletes: result.suspendedPushDeletes.length,
    rejected: (result.rejectedPushes ?? []).map(({ path, reason, message }) => ({ path, reason, message })),
    failures: result.failures ?? [],
  });
}

/* ============================================================================
   多标签页互斥（issue #3，`tabLock.ts`）
   ============================================================================ */

/** 这个标签页持有的同步锁（只在网页端；桌面 / Android 永远是 null）。 */
let heldLock: HeldSyncLock | null = null;
/**
 * 正在排队等的锁：持锁的标签页关掉 / 切走后，浏览器把锁交过来，这边随即接上同步。
 * `abort` 取消排队；`over` 在排队结束时触发（轮到了，或不等了），请对方代办的事随之作废。
 */
interface LockWait {
  key: string;
  abort: AbortController;
  over: AbortController;
}
let lockWait: LockWait | null = null;
/** 持锁 / 排队期间收其他标签页消息的退订函数。 */
let tabsOff: (() => void) | null = null;
/** 最近一次接上（`binding.start()`）；没在接时是已完成的。 */
let attaching: Promise<void> = Promise.resolve();

function startBinding(): Promise<void> {
  attaching = binding.start();
  return attaching;
}

function lockKeyFor(record: WorkspaceRecord): string | null {
  // 桌面版一个笔记本一个窗口、主进程管同步；Android 是单 WebView —— 都不需要标签页互斥。
  if (devicePlatform() !== "web") return null;
  return syncLockKey(record);
}

function adoptSyncLock(lock: HeldSyncLock): void {
  heldLock = lock;
  tabsOff?.();
  const { key } = lock;
  const sendConflicts = (): void => postToTabs({ type: "conflicts", key, conflicts: syncUiStore.get().last?.conflicts ?? [] });
  let sent = syncUiStore.get().last?.conflicts;
  const offs = [
    onTabMessage(key, (message) => {
      if (message.type === "local-write") void checkLocalChangesAndSchedule();
      else if (message.type === "hello") sendConflicts();
    }),
    answerTabs(key, answerTab),
    syncUiStore.subscribe(() => {
      const conflicts = syncUiStore.get().last?.conflicts;
      if (conflicts === sent) return;
      sent = conflicts;
      sendConflicts();
    }),
  ];
  tabsOff = () => {
    for (const off of offs) off();
  };
}

/** 放掉持有的锁、停止排队（关笔记本 / 换笔记本 / 这个笔记本不再需要同步）。 */
function releaseSyncLock(): void {
  tabsOff?.();
  tabsOff = null;
  heldLock?.release();
  heldLock = null;
  lockWait?.abort.abort();
  lockWait?.over.abort();
  lockWait = null;
}

/* ============================================================================
   同一个笔记本的其他标签页
   ============================================================================ */

/**
 * 同步自己写下的路径（写入通知里没有它们）也告诉其他标签页；应用自己的写入、收到之后的刷新都在
 * 库层（`data/tabPeers.ts`）。`key` 为 null（桌面 / Android）时没有别的标签页。
 */
function announceFiles(key: string | null | undefined, paths: string[]): void {
  if (key && paths.length > 0) postToTabs({ type: "files", key, paths });
}

/** 替别的标签页写过、或请别的标签页写过这一篇：刷新这个标签页里打开的那份。 */
async function refreshOpenNote(path: string): Promise<void> {
  try {
    const { applyExternalPaths } = await loadLibrary();
    await applyExternalPaths([path]);
  } catch (error) {
    console.warn("[opennote] 磁盘变化后刷新界面失败", error);
  }
}

/** 没拿到锁、排着队的标签页：收持锁那边的消息。 */
function listenToHolder(key: string): void {
  tabsOff?.();
  tabsOff = onTabMessage(key, (message) => {
    if (message.type !== "conflicts") return;
    const { conflicts } = message;
    syncUiStore.set((prev) => ({ ...prev, last: { ...EMPTY_SUMMARY, conflicts } }));
  });
  if (!supportsTabMessages()) return;
  setUnsavedEditKeeper(keepUnsaved);
  postToTabs({ type: "hello", key });
}

/** 没拿到锁的标签页不自己同步，概要里只有持锁那边发来的冲突清单。 */
const EMPTY_SUMMARY: LastSyncSummary = {
  at: 0, pushed: 0, pulled: 0, deleted: 0, remoteDeleted: 0, conflicts: [], unknownDids: 0, suspendedDeletes: 0, treeTruncated: false,
};

/** 请持锁的标签页代办；等的时候锁换到了这里，就返回 `moved`（这边已经自己接上了）。 */
async function askHolder(wait: LockWait, request: TabRequest): Promise<{ result: unknown } | "moved"> {
  try {
    return { result: await askLockHolder(wait.key, request, wait.over.signal) };
  } catch (error) {
    if (!wait.over.signal.aborted) throw error;
    await attaching;
    return "moved";
  }
}

/** 等这么久还没办完，就先把没落盘的字在历史里留一份。 */
const KEEP_BACKUP_AFTER_MS = 2000;

/** `keepUnsaved` 在没拿到锁的标签页里的那一半：账本归持锁的标签页写，请它记。 */
async function keepUnsavedThroughHolder(edit: UnsavedEdit, wait: LockWait): Promise<KeepOutcome> {
  const sides = await edit.compare();
  if (sides === null) return "settled";
  const slow = setTimeout(() => void edit.backup(sides.content), KEEP_BACKUP_AFTER_MS);
  try {
    const answer = await askHolder(wait, { method: "keep", path: edit.path, content: sides.content });
    if (answer === "moved") return await keepUnsaved(edit);
    // 那边已经写过盘了；这里再写一次同样的内容，让库层记下「磁盘上是我这一版」。
    if (answer.result === "kept") return (await edit.write(sides.content)) ? "kept" : "settled";
    return answer.result as KeepOutcome;
  } finally {
    clearTimeout(slow);
  }
}

/**
 * 持锁的标签页：替别的标签页办事。正在接上时返回 null（对方会再问）；
 * 接不上（云端笔记本没了、连不上）就按这个标签页自己遇到时一样答复，不能让对方一直等着存不了盘。
 */
function answerTab(request: TabRequest): Promise<unknown> | null {
  const backend = currentBackend;
  if (backend === null || binding.phase() === "attaching") return null;
  switch (request.method) {
    case "keep": {
      const { path, content } = request;
      return keepUnsaved({
        path,
        compare: async () => {
          const disk = (await backend.exists(path)) ? await backend.readText(path) : null;
          return disk === content ? null : { content, disk };
        },
        write: async (text) => {
          await backend.writeText(path, text);
          return true;
        },
        // 字在提问的那个标签页里，由它自己留。
        backup: async () => undefined,
      }).then(async (outcome) => {
        if (outcome === "kept") await refreshOpenNote(path);
        return outcome;
      });
    }
    case "preview":
      return previewConflict(request.path);
    case "resolve":
      return resolveConflict(request.path, request.direction);
    case "sync":
      return manualSync().then(() => null);
  }
}

/* ============================================================================
   切走时还没跑完的那一轮
   ============================================================================ */

/**
 * 已经切走、最后一轮还没收尾的会话（键 = `syncLockKey`）。
 *
 * 那一轮推上去、拉下来的都是真的，账本要等它收尾再写最后一次；不写的话，下次打开这个笔记本会拿着
 * 旧基线，把自己推过的内容当成别人改的。标签页的锁也留到那时才放 —— 它其实还在同步。
 */
const retiring = new Map<string, { writes: LedgerWriteQueue; lock: HeldSyncLock | null }>();

/** 当前会话让位。正在跑一轮 ⇒ 账本队列留到那一轮收尾（`settleRetired`）；空闲 ⇒ 立刻封口。 */
function retireActiveSession(): void {
  const writes = activeLedgerWrites;
  const busy = activeSession?.runner.status().phase === "syncing";
  activeLedgerWrites = null;
  activeSession = null;
  if (writes === null) return;
  if (busy && currentRecord !== null) {
    const key = syncLockKey(currentRecord);
    const lock = heldLock?.key === key ? heldLock : null;
    if (lock !== null) heldLock = null;
    retiring.set(key, { writes, lock });
    pendingLedgerFlush = pendingLedgerFlush.then(() => writes.flush());
    return;
  }
  pendingLedgerFlush = pendingLedgerFlush.then(() => writes.seal());
}

/** 会话的一轮收尾了：它已经让位的话，写最后一次账本、封口、放锁。没让位就什么都不做。 */
function settleRetired(key: string, writes: LedgerWriteQueue, ledger: SyncLedger): void {
  const entry = retiring.get(key);
  if (entry?.writes !== writes) return;
  writes.enqueue(ledger);
  void writes.seal().then(() => {
    // 落盘期间同一个笔记本又被打开了：条目和锁已经由 `takeBackRetired` 接走。
    if (retiring.get(key) !== entry) return;
    retiring.delete(key);
    entry.lock?.release();
  });
}

/**
 * 又打开了那一轮还没收尾的笔记本：旧账本就此封口（迟到的写入会盖掉新会话的账本），锁直接接回来。
 */
async function takeBackRetired(record: WorkspaceRecord): Promise<void> {
  const key = syncLockKey(record);
  const entry = retiring.get(key);
  if (entry === undefined) return;
  retiring.delete(key);
  if (entry.lock !== null) {
    releaseSyncLock();
    adoptSyncLock(entry.lock);
  }
  await entry.writes.seal();
}

function waitForTurn(key: string): void {
  if (lockWait?.key === key) return;
  lockWait?.abort.abort();
  lockWait?.over.abort();
  const abort = new AbortController();
  const wait: LockWait = { key, abort, over: new AbortController() };
  lockWait = wait;
  listenToHolder(key);
  void waitForSyncLock(key, abort.signal).then((lock) => {
    if (!lock) return;
    const stillWanted = lockWait?.abort === abort && currentRecord !== null && lockKeyFor(currentRecord) === key;
    if (!stillWanted) {
      lock.release();
      return;
    }
    lockWait = null;
    adoptSyncLock(lock);
    // 轮到我们了：重新接上（这次 `claimSyncLock` 会看到锁已经在手上）。
    void startBinding();
    wait.over.abort();
  });
}

/**
 * 为当前笔记本拿同步锁。`ok` = 可以建会话（拿到了 / 本来就持有 / 环境不支持锁）；
 * `busy` = 另一个标签页正在同步它，已经排上队。
 */
async function claimSyncLock(record: WorkspaceRecord): Promise<"ok" | "busy"> {
  const key = lockKeyFor(record);
  if (!key) return "ok";
  if (heldLock?.key === key) return "ok";
  releaseSyncLock();
  const result = await tryAcquireSyncLock(key);
  if (result.kind === "unsupported") return "ok";
  // 拿锁期间笔记本被关掉 / 换掉了：这把锁已经不属于任何人，立刻还回去。
  if (currentRecord === null || lockKeyFor(currentRecord) !== key) {
    if (result.kind === "held") result.lock.release();
    return "busy";
  }
  if (result.kind === "held") {
    adoptSyncLock(result.lock);
    return "ok";
  }
  waitForTurn(key);
  return "busy";
}

/** 这次 attach 已经被后来的一次取代：结果由绑定层按代次丢掉，锁归后来那次，这里不许放。 */
const SUPERSEDED: AttachResult = { ok: false, reason: "disabled", message: "已经换了笔记本" };

/**
 * attach 的外壳：除了「另一个标签页在同步」，其余跳过（没开同步、没登录、待解锁……）
 * 都不该占着锁 —— 否则排在后面的标签页永远轮不到。
 */
async function attachCurrent(): Promise<AttachResult> {
  const result = await attachCurrentInner();
  if (result === SUPERSEDED) return result;
  if (!result.ok && result.reason !== "other-tab") releaseSyncLock();
  gitignoreProblem = asGitignoreProblem(result);
  gitignoreOff?.();
  gitignoreOff = gitignoreProblem === null ? null : listenForGitignore();
  return result;
}

/* ============================================================================
   因为根 `.gitignore` 停着
   ============================================================================ */

interface GitignoreProblem {
  reason: "gitignore-unreadable" | "gitignore-invalid";
  message: string;
}
/** 最近一次接入是不是停在根 `.gitignore` 上（读不出来 / 解析失败）。 */
let gitignoreProblem: GitignoreProblem | null = null;
/** 停着时除了写入通知还在听的（见 `listenForGitignore`）；接上 / 关掉时退订。 */
let gitignoreOff: (() => void) | null = null;
/** 每次核对 +1：先后两次核对交错时，只有后一次的结论算数。 */
let gitignoreCheck = 0;
/** 读到空的 / 读不到时，隔这么久再看一次：别的程序可能正写到一半（先清空或先删掉，再写）。 */
const GITIGNORE_SETTLE_MS = 1000;

function asGitignoreProblem(result: AttachResult): GitignoreProblem | null {
  if (result.ok || (result.reason !== "gitignore-unreadable" && result.reason !== "gitignore-invalid")) return null;
  return { reason: result.reason, message: result.message };
}

const pausedByGitignore = (): boolean => gitignoreProblem !== null && binding.phase() === "skipped";

function unreadableGitignore(error: unknown): GitignoreProblem {
  // 界面标题已经说了「同步已暂停」，这里只要读文件报的那句。
  const message = error instanceof GitignoreReadError ? error.detail : error instanceof Error ? error.message : String(error);
  return { reason: "gitignore-unreadable", message };
}

/** 写入通知里没有的两种：别的标签页改的（停着的时候没有锁，没在听它们），和桌面版只改了权限的（文件监听不一定报，回到窗口时再看）。 */
function listenForGitignore(): () => void {
  const recheck = (): void => void recheckGitignore();
  const key = currentRecord === null ? null : lockKeyFor(currentRecord);
  if (key !== null) {
    return onTabMessage(key, (message) => {
      if (message.type === "files" && message.paths.includes(GITIGNORE_FILE)) recheck();
    });
  }
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener("focus", recheck);
  return () => window.removeEventListener("focus", recheck);
}

/**
 * `.gitignore` 可能变了：因为它停着的话，好了就重新接上，还是坏的就只更新原因。
 *
 * 先自己读一遍再决定，不直接去接：改来改去都是坏的时，不该每次都重走一遍接入。
 * 真正用的规则由接入时重新读，不用这里读到的。
 */
async function recheckGitignore(): Promise<void> {
  // 正在接：它可能已经读过旧的那一份，等它有结论再看。
  await attaching;
  const backend = currentBackend;
  if (backend === null || !pausedByGitignore()) return;
  const check = ++gitignoreCheck;
  const token = attachToken;
  const outdated = (): boolean => check !== gitignoreCheck || token !== attachToken;
  const problem = await findGitignoreProblem(backend, outdated);
  if (outdated()) return;
  if (problem === null) {
    void startBinding();
    return;
  }
  gitignoreProblem = problem;
  syncUiStore.set((prev) => ({ ...prev, ...problem }));
}

async function findGitignoreProblem(backend: FileSystemBackend, outdated: () => boolean): Promise<GitignoreProblem | null> {
  const read = (): Promise<string> => readGitignoreText((path) => backend.readText(path));
  let text: string;
  try {
    text = await read();
    if (text.trim() === "") {
      await new Promise((resolve) => setTimeout(resolve, GITIGNORE_SETTLE_MS));
      if (outdated()) return null;
      // 整个文件夹都读不到（移动硬盘拔了）时也是「找不到」，不能当成删掉了它。
      await backend.list("");
      text = await read();
    }
  } catch (error) {
    return unreadableGitignore(error);
  }
  const invalid = createIgnoreRules(text).lastError();
  return invalid === null ? null : { reason: "gitignore-invalid", message: invalid.message };
}

/** attach 的真身：读密钥 → 标签页互斥 → （E2EE）解锁 → 账本 → attach。可预期的跳过返回 ok:false。 */
async function attachCurrentInner(): Promise<AttachResult> {
  // 先领号再等落盘：反过来的话，连着两次重新接上（关掉又马上打开）时先到的那次会拿到更大的号，
  // 两次都被当成过期的丢掉，还各在云端新建一个笔记本。
  const token = ++attachToken;
  const previousLedgerWrites = activeLedgerWrites;
  activeLedgerWrites = null;
  if (previousLedgerWrites !== null) pendingLedgerFlush = pendingLedgerFlush.then(() => previousLedgerWrites.seal());
  // 同一个工作区重连 / 换工作区时，先把上一份账本写完；否则旧写可能晚于
  // 新一轮的写完成，把刚建立的基线覆盖回旧快照。
  await pendingLedgerFlush;
  if (token !== attachToken) return SUPERSEDED;

  const record = currentRecord;
  const backend = currentBackend;
  ledgerFailure = null;
  // 旧会话的 runner 已被绑定层停掉（dispose 后不再响应），别再往它身上挂写入通知。
  activeSession = null;
  if (!record || !backend) return { ok: false, reason: "disabled", message: "没有打开的笔记本" };
  const ui = forCurrentSession(token);
  const log = ui(onBindingLog);
  await takeBackRetired(record);
  if (token !== attachToken) return SUPERSEDED;
  // 先看这个笔记本开没开同步：没开就是一个普通笔记本，登没登录都与它无关。
  let config = normalizeSyncConfig(record.sync);
  if (!config.enabled) return { ok: false, reason: "disabled", message: "这个笔记本没有开启同步" };
  const credentials = currentCredentials();
  if (!credentials) return { ok: false, reason: "signed-out", message: "这台设备还没有登录同步账号" };
  if (config.baseUrl !== credentials.server) {
    return { ok: false, reason: "other-server", message: `这个笔记本绑的是 ${config.baseUrl}，而这台设备登录的是 ${credentials.server}` };
  }
  // 换了账号：旧 id 是别的账号的笔记本，不去访问；也不自动传到新账号下（内容可能不该出现在那里），等用户点。
  if (boundToOtherAccount(config, credentials.accountId)) {
    clearRoundSummary();
    return { ok: false, reason: "other-account", message: "这个笔记本绑的是另一个同步账号" };
  }
  /*
   * 标签页互斥（issue #3）放在**一切会动云端或账本的事之前**：按名字配对云端笔记本
   * （可能新建）、读写 `.opennote/sync.json` 都只该由持锁的那一个标签页做。
   */
  if ((await claimSyncLock(record)) === "busy") {
    return { ok: false, reason: "other-tab", message: "这个笔记本正在另一个标签页里同步" };
  }
  if (token !== attachToken) return SUPERSEDED;
  config = await resolveRemoteNotebook(record, config, log);
  if (token !== attachToken) return SUPERSEDED;
  const boundRecord: WorkspaceRecord = { ...record, sync: config };
  currentRecord = boundRecord;

  // 加密笔记本要先解锁：没有 encRoot 就停在「待解锁」，**绝不**退回明文。
  const encRoot = config.cryptoMode === "user-key" ? currentEncRoot() : null;
  if (config.cryptoMode === "user-key" && encRoot === null) {
    return { ok: false, reason: "locked", message: "这个笔记本是端到端加密的，输入加密口令解锁后才能同步" };
  }

  const { ledger, reused: ledgerReused } = await loadLedger(backend, boundRecord, log);
  const ledgerWrites = createLedgerWriteQueue((snapshot) => writeSyncLedger(backend, snapshot), {
    onError: (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      log(`[sync] 账本落盘失败：${message}`);
      ui(onLedgerWriteFailed)(message);
      // 已经切走的笔记本没有界面可以显示，记进它自己的「最近同步」。
      if (token !== attachToken) recordSyncHistory(config.notebookId, failureEntry("error", ledgerFailureText(message), Date.now()));
    },
    onWritten: () => {
      ui(onLedgerWritten)();
    },
    onCoalesced: (stats) => {
      log(`[sync] 账本写盘忙，已合并为最新版（累计合并 ${stats.coalesced} 次）`);
    },
  });
  const hashCache = await loadHashCache(backend, config.cryptoMode, ledgerReused);
  /** 上一次把账本落盘的时间（见下面 `heartbeat` 的说明：心跳式落盘）。 */
  let lastLedgerWriteAt = 0;
  /**
   * 账本「心跳式落盘」：**与进度回调解耦**（L3）。
   *
   * 以前只有 `onProgress` 会触发它，而进度只在"真的写成功了"时才推进 ——
   * 冲突多的一轮心跳次数就被压低，长轮次中途失败时可恢复的断点变粗。
   * 现在进度、落地、轮次成功三处都会调它，2 秒节流仍然负责压住写盘频率。
   */
  const heartbeat = (): void => {
    const at = Date.now();
    if (at - lastLedgerWriteAt < LEDGER_HEARTBEAT_MS) return;
    lastLedgerWriteAt = at;
    ledgerWrites.enqueue(ledger);
  };
  let gitignoreText: string;
  try {
    gitignoreText = await readGitignoreText((path) => backend.readText(path));
  } catch (error) {
    if (token !== attachToken) return SUPERSEDED;
    return { ok: false, ...unreadableGitignore(error) };
  }
  /*
   * 实时推送：网页/移动用 `EventSource`；桌面端由主进程建流、经 IPC 推事件
   * （桌面 CSP 不放 https，渲染层里 `new EventSource(远端)` 会被静默拦掉）。
   *
   * 主进程那条桥是**可选**的：旧版 preload 没有它时 `supportsDesktopStream()` 为假，
   * 这里退回 `EventSource` —— 桌面端在旧版上会拿不到实时（四个触发源照常工作），
   * 而不是整条同步挂掉。
   */
  const streamBridge = desktopSyncBridge();
  const openEventStream = (url: string) =>
    supportsDesktopStream(streamBridge)
      ? createDesktopEventStream({ url, bridge: streamBridge })
      : (new EventSource(url) as unknown as EventStreamLike);

  const result = await attachWorkspaceSync({
    record: boundRecord,
    ledger,
    backend,
    authToken: credentials.token,
    gitignoreText,
    loadIgnoreRules: () => readGitignoreText((path) => backend.readText(path)),
    hashCache,
    cursorStore,
    notebookKeyForNotebook: (notebookId) => {
      if (config.cryptoMode !== "user-key" || encRoot === null) return undefined;
      /*
       * ★★ 拿不到 `encRoot` 时**必须返回 undefined**（让 attach 抛），**绝不能**退化成空字节：
       * HKDF 对空输入不报错，会派生出一把「错误但形状正确」的密钥 —— 推上去的密文其它设备全都解不开，
       * 而服务端不会拒绝（它只有密文）。
       */
      return deriveNotebookKey(encRoot, notebookId);
    },
    // 文件名对照表（`m:pathmap`）的密钥：全新设备靠它认出别的设备建的加密文件。
    ...(encRoot === null ? {} : { pathMapKey: derivePathMapKey(encRoot) }),
    onSynced: (synced) => handleSynced(backend, ledgerWrites, ledger, synced, hashCache, ui),
    /**
     * ★ **拉取落地后按路径刷新界面**。
     *
     * 这一条以前是**缺的**（`attach.ts` 根本没有这个口子），后果是：
     * 同步把 500 篇笔记拉到了磁盘上，而侧栏还是空的 —— 用户看到的就是
     * 「A 同步完了，B 什么都没收到」。桌面端的主进程 watcher 救不了它，
     * 因为它会把「应用自己经 IPC 写过的路径」在 1.5 秒窗口内过滤掉，
     * 而拉取落盘走的正是同一条 IPC（见 `library.applyExternalPaths` 的注释）。
     */
    onApplied: (paths) => {
      heartbeat();
      void (async () => {
        try {
          announceFiles(lockKeyFor(record), paths);
          const { applyExternalPaths } = await loadLibrary();
          // 库层刷新的是**当前打开的**笔记本：切走之后，旧会话的路径不能拿去刷新新笔记本。
          await ui(applyExternalPaths)(paths);
        } catch (error) {
          console.warn("[opennote] 同步落地后刷新界面失败", error);
        }
      })();
    },
    /**
     * 进度回调同时充当**账本落盘的心跳**。
     *
     * 为什么要它：`handleSynced` 只在**整轮成功**后写账本（`appSync.ts` 的
     * `onSynced`），而一轮同步可能跑几分钟（500 篇 ≈ 4 分钟）。
     * 中途撞限流 429 / 用户关窗 / 断网 ⇒ 这一轮抛异常 ⇒ 一次都不写 ⇒
     * 下一轮**从第 1 篇重新拉**，永远同步不完（实测：拉到 65 篇被中断，账本目录都不存在）。
     * 这里每 2 秒落一次盘，让「已经拉下来的那些」算数。
     */
    onProgress: (progress) => {
      // 每轮开头都会报一次 0/N：那时账本还没有任何新内容。
      if (progress.done > 0) heartbeat();
    },
    // 推送、写本机之前先把「要发 / 要写的是哪一版」写到盘上；走同一条写盘队列。
    persistLedger: () => {
      lastLedgerWriteAt = Date.now();
      return ledgerWrites.persist(ledger);
    },
    // 实时状态（含进度）进 store —— 对话框与状态栏都从这里读。
    // 与绑定层同一个出口：401 / 账号停用还要落到账号状态上（设置页据此切到「重新登录」）。
    onStatus: (status) => {
      ui(onBindingStatus)(status);
      if (status.phase === "error" && status.code === LEDGER_SEALED_CODE) {
        void recordSealedRound(sessionKey(record, config.notebookId), ledgerWrites, config.notebookId, status);
      } else {
        recordFailure(config.notebookId, status);
      }
      if (status.phase !== "syncing") settleRetired(syncLockKey(record), ledgerWrites, ledger);
    },
    openEventStream,
    // 日志只进 `logs`（诊断折叠区），不是错误。
    log,
  });
  /*
   * ★ 迟到的结果不许接管（绑定层按代次停掉它的 controller，但这里的模块状态它管不到）：
   * 切工作区 / 改配置时两次 attach 交错，慢的那次后回来会把 `activeSession` 换成一个
   * **已被停掉**的会话 —— 之后每次保存都排进一个 dispose 过的 runner，再也不推送；
   * 关掉工作区之后才回来的那次还会把库层的处理函数重新登记上。
   */
  if (token !== attachToken) {
    void ledgerWrites.seal();
    return result.ok ? result : SUPERSEDED;
  }
  if (result.ok) {
    activeSession = result.session;
    activeLedgerWrites = ledgerWrites;
    latestSession.set(sessionKey(record, config.notebookId), ledgerWrites);
    // 上次没决定的删除：接上时可能「已是最新」而不跑同步，所以这里就要显示出来。
    syncUiStore.set((prev) => ({ ...prev, pendingDeletions: undecidedDeletions(ledger) }));
    // 从现在起，库层遇到「没落盘的字撞上磁盘新版」交给同步记成冲突，不再是磁盘赢。
    setUnsavedEditKeeper(keepUnsaved);
  }
  return result;
}

/* ============================================================================
   对 App 暴露的生命周期
   ============================================================================ */

/** 工作区打开（或同步配置变更）时调用；内部自会处理「关掉旧的、接上新的」。 */
export async function openWorkspaceSync(record: WorkspaceRecord, backend: FileSystemBackend): Promise<void> {
  const previous = currentRecord;
  if (previous !== null && syncLockKey(previous) !== syncLockKey(record)) {
    // 没先关就换了笔记本：上一个会话从这一刻起就不是当前会话了。
    void closeWorkspaceSync();
  }
  currentRecord = record;
  currentBackend = backend;
  // 换了一个工作区（不是同一个重开）⇒ 上一份同步概要不再属于这里（L8，见 closeWorkspaceSync 的说明）。
  if (previous === null || previous.id !== record.id) {
    clearStatus();
    syncUiStore.set((prev) => ({ ...prev, last: null, pendingDeletions: [] }));
  }
  subscribeWorkspaceWrites();
  await loadAccount();
  await startBinding();
}

/**
 * 工作区关闭时调用：停掉绑定、清掉会话、撤掉登记在库层的处理函数。
 *
 * 返回的 Promise 在已经排队的账本落盘结束后 resolve。React 的 effect cleanup
 * 不能 await，但下一次 open 会经 attach 等它；浏览器真正卸载页面时受生命周期
 * 限制，无法保证异步写完成（与普通笔记落盘的丢失窗口相同）。
 */
export function closeWorkspaceSync(): Promise<void> {
  retireActiveSession();
  const flushed = pendingLedgerFlush;
  currentRecord = null;
  currentBackend = null;
  attachToken += 1;
  gitignoreOff?.();
  gitignoreOff = null;
  unsubscribeWorkspaceWrites();
  binding.stop();
  releaseSyncLock();
  setUnsavedEditKeeper(null);
  /*
   * ★ `last` 必须一起清掉（L8）：它是「最近一次成功同步的概要」，带着冲突清单、
   * 增删计数与 `treeTruncated` —— 但这些事实都属于**上一个工作区**。
   * 留着它，新工作区在第一轮同步完成前会显示别人的统计（状态栏「N 条删除已暂缓」、
   * 对话框里一串不属于它的冲突），用户可能据此做错误操作。
   */
  clearStatus();
  syncUiStore.set((prev) => ({ ...prev, last: null, pendingDeletions: [] }));
  return flushed;
}

/**
 * 订阅「有字节落盘」→ 去抖推一次。
 *
 * ## 为什么订阅的不是 `library.onLocalFlush`
 *
 * 那个事件只在库层的 `flushNote()` / `flushAll()` 里发 ——
 * 于是**绕过库层直写后端的产地（收件箱入库、导入 / 迁移、GitHub 拉取）一条都不通知**。
 * 用户实测的症状：「收件箱入库后 A 设备不推送，B 设备要等 A 手动同步」。
 *
 * 现在订阅的是 `FileSystemBackend` 那一层的写入通知（`src/fs/writeLog.ts`）：
 * 所有产地共用一个后端对象，所以新增产地自动接入，不需要谁记得来加一行。
 *
 * ## 两道过滤，缺一不可
 *
 * 1. **只有真的动了内容才推**（`write.content`）：`mkdir` 不推 ——
 *    目录本身不过同步（`selectSyncableEntries` 丢弃 `isDir`），推一轮也只会是空转。
 * 2. **不在同步范围里的路径不推**：最要紧的是 `.opennote/**` ——
 *    账本（`sync.json`）、元数据、收件箱暂存在这个目录下，**每轮同步自己都会写它们**。
 *    不排除的话，一轮同步写完账本就触发下一轮，形成自我驱动的循环。
 *
 *    这里用的是 `ignore.ts` 的**同一套内置判定**（不是另抄一张目录表）：
 *    同步范围只有一个产地，过滤它就必须走它，否则两张表迟早漂移。
 *    注意内置集里没有「所有隐藏路径」这条规则 —— `.gitignore` 是精确文件名命中、
 *    `.assets` 是正常目录（要同步的附件），所以这里只按内置集判，不额外加「点开头就排除」。
 */
function subscribeWorkspaceWrites(): void {
  if (writeUnsubscribed) return;
  const rules = createDefaultIgnoreRules();
  writeUnsubscribed = onWorkspaceWrite((write) => {
    if (!write.content) return;
    // 说不出路径的外部改动：没法按路径过滤，先核对本地有没有真改动再决定推不推。
    if (write.pathsUnknown) {
      if (!activeSession && lockWait) postToTabs({ type: "local-write", key: lockWait.key });
      else {
        void checkLocalChangesAndSchedule();
        void recheckGitignore();
      }
      return;
    }
    /*
     * `.gitignore` 自己不同步，但它改变的是同步范围：运行中改了之后必须重新扫描。
     * 具体重读发生在下一轮 `syncOnce` 开头（`loadIgnoreRules`），这里只负责触发。
     * 因为它停着（没有会话）时看它好了没有。
     */
    if (write.paths.some((path) => normalizePath(path) === GITIGNORE_FILE)) {
      if (activeSession) activeSession.runner.scheduleAfterLocalWrite();
      else if (lockWait) postToTabs({ type: "local-write", key: lockWait.key });
      else void recheckGitignore();
      return;
    }
    // 全是忽略路径（账本 / 元数据 / 收件箱暂存）⇒ 这一批与同步范围无关。
    const synced = write.paths.map(normalizePath).filter((path) => !shouldSkipEntry(rules, path, false));
    if (synced.length === 0) return;
    if (activeSession) activeSession.runner.scheduleAfterLocalWrite();
    // 另一个标签页在同步这个笔记本（issue #3）：本地写入照常，只是告诉它去推。
    else if (lockWait) postToTabs({ type: "local-write", key: lockWait.key });
  });
}

/** 正在核对本地（聚焦 + visibilitychange 常常一起来，不必扫两遍）。 */
let localCheckRunning = false;

/**
 * 外部改动但路径未知时：只扫本地（有哈希缓存，不发请求），真有未推改动才排一次推送。
 *
 * 不直接排推送是因为浏览器 / 手机每次回到前台都会来这么一下 —— 无条件推一轮
 * 就是每次切回来都白发两三个请求。
 */
async function checkLocalChangesAndSchedule(): Promise<void> {
  const session = activeSession;
  if (!session || localCheckRunning) return;
  // 正在同步：直接排一次，单飞会把它合并成「这一轮跑完再来一轮」。
  if (session.runner.status().phase === "syncing") {
    session.runner.scheduleAfterLocalWrite();
    return;
  }
  localCheckRunning = true;
  try {
    const dirty = await session.hasLocalChanges().catch(() => true);
    if (dirty && activeSession === session) session.runner.scheduleAfterLocalWrite();
  } finally {
    localCheckRunning = false;
  }
}

/** 退订写入通知（关工作区 / 登出）。没开同步的笔记本一个监听都不该留。 */
function unsubscribeWorkspaceWrites(): void {
  const off = writeUnsubscribed;
  writeUnsubscribed = null;
  if (off) off();
}

/** 本地写盘之后 → 去抖推一次。**保留给显式调用方**（写入通知是主路径）。 */
export function scheduleAfterLocalWrite(): void {
  activeSession?.runner.scheduleAfterLocalWrite();
}

/** 手动「立即同步」。返回值给对话框展示；错误已经落在 status 里。 */
export async function manualSync(): Promise<SyncOnceResult | null> {
  if (activeSession === null && lockWait !== null) return askHolder(lockWait, { method: "sync" }).then(() => null);
  // 接入失败、正等着退避重试：点「现在重试」就立刻重新接，不等定时器。
  // 云端笔记本已不存在时没有退避在等，重试也不会好：等用户决定要不要重新上传。
  const waitingToRetry = binding.phase() === "idle" && sessionStatus?.phase !== "notebook-gone";
  if (currentRecord !== null && (waitingToRetry || pausedByGitignore())) await startBinding();
  return (await binding.controller()?.syncNow()) ?? null;
}

/**
 * 读一份冲突的**两边正文**（界面画 diff 用）。只读 —— 在用户还没决定之前，
 * 绝不能顺手把任何一边写下去。
 */
export async function previewConflict(path: string): Promise<ConflictPreview | null> {
  if (activeSession === null && lockWait !== null) {
    const answer = await askHolder(lockWait, { method: "preview", path });
    if (answer !== "moved") return answer.result as ConflictPreview | null;
  }
  const session = activeSession;
  if (!session) return null;
  return readConflictPreview(session, path);
}

/**
 * 冲突裁决：用户点「采用远端」或「保留我的版本」之后调用。
 *
 * 先把编辑器里没落盘的字写下去（「我的版本」是用户眼前那一份），裁决完按路径刷新打开的笔记
 * —— 否则编辑器还停在被放弃的旧文上，接着写的字会被换掉。成功后**自动再同步一轮**，
 * 把另一端也带到收敛状态。任何一步失败都如实返回 `ok: false`，批量裁决据此停下。
 */
export async function resolveConflict(path: string, direction: "remote" | "local"): Promise<ResolutionOutcome> {
  if (activeSession === null && lockWait !== null) return resolveThroughHolder(lockWait, path, direction);
  const session = activeSession;
  if (!session) return { path, ok: false, error: "同步还没有接上" };
  const backend = currentBackend;
  const { applyExternalPaths, flushUnsaved } = await loadLibrary();
  let outcome: ResolutionOutcome;
  try {
    await flushUnsaved(path);
    if (activeSession !== session) return { path, ok: false, error: "同步刚刚重新接上，没有裁决，请再点一次。" };
    outcome = direction === "remote" ? await resolveConflictWithRemote(session, path) : await resolveConflictWithLocal(session, path);
  } catch (error) {
    return { path, ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (!outcome.ok) return outcome;
  // 库层刷新的是当前打开的笔记本；同一个笔记本只是重新接上（会话换了）时照样要刷新。
  if (currentBackend === backend) {
    const touched = outcome.trashPath === undefined ? [path] : [path, outcome.trashPath];
    announceFiles(heldLock?.key, touched);
    await applyExternalPaths(touched);
  }
  // 裁决期间切走了笔记本：清单和「再同步一轮」都已经是另一个笔记本的，不能动。
  if (activeSession === session) {
    // 先把这一条从清单里摘掉：随后那一轮同步若失败/被跳过，界面也不该还挂着已裁决的冲突。
    syncUiStore.set((prev) =>
      prev.last === null ? prev : { ...prev, last: { ...prev.last, conflicts: prev.last.conflicts.filter((item) => item.path !== path) } },
    );
    await manualSync();
  }
  return outcome;
}

/**
 * 删除保护拦下的那批：确认删除 / 恢复这些文件。
 *
 * 决定先记进账本并落盘，再同步一轮去执行 —— 这一轮若断网，恢复后会接着做，不用再点一次。
 * `paths` 由界面给（用户看到的就是这些），这会儿新拦下的不会被顺带确认掉。
 */
export async function resolvePendingDeletions(side: DeletionSide, paths: readonly string[], decision: DeletionDecision): Promise<void> {
  const session = activeSession;
  if (!session) throw new Error("同步还没有接上");
  decideDeletions(session.ledger, side, paths, decision);
  activeLedgerWrites?.enqueue(session.ledger);
  syncUiStore.set((prev) => ({ ...prev, pendingDeletions: undecidedDeletions(session.ledger) }));
  await manualSync();
}

/** 没拿到锁的标签页里点了裁决：先把这边没落盘的字写下去，再请持锁的标签页裁决。 */
async function resolveThroughHolder(wait: LockWait, path: string, direction: "remote" | "local"): Promise<ResolutionOutcome> {
  try {
    const { flushUnsaved } = await loadLibrary();
    await flushUnsaved(path);
    const answer = await askHolder(wait, { method: "resolve", path, direction });
    if (answer === "moved") return { path, ok: false, error: "同步刚刚换到这个标签页，没有裁决，请再点一次。" };
    await refreshOpenNote(path);
    return answer.result as ResolutionOutcome;
  } catch (error) {
    return { path, ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/* ============================================================================
   设置页用的笔记本动作
   ============================================================================ */

/** 登录 / 退出 / 解锁之后：当前笔记本重新接上（没打开笔记本就什么都不做）。 */
onAccountChange(() => {
  if (currentRecord && currentBackend) void startBinding();
});

/**
 * 打开 / 关掉一个笔记本的同步。打开时只记「开 + 服务器 + 新建时用的加密方式」，
 * 对上云端哪个笔记本留到它被打开时再定（见 `resolveRemoteNotebook`）。
 */
export function setWorkspaceSyncEnabled(record: WorkspaceRecord, enabled: boolean, cryptoMode: "none" | "user-key" = "none"): WorkspaceRecord | null {
  const credentials = currentCredentials();
  const current = normalizeSyncConfig(record.sync);
  let updated: WorkspaceRecord | null;
  if (!enabled) {
    updated = updateWorkspaceSync(record.id, { ...current, enabled: false });
  } else {
    if (!credentials) throw new Error("还没有登录同步账号");
    // 换了服务器 / 换了账号 / 云端那个已经不在了：之前对上的云端笔记本不作数了。
    const usable = current.baseUrl === credentials.server && !boundToOtherAccount(current, credentials.accountId) && !goneNotebooks.has(goneKey(current));
    updated = updateWorkspaceSync(record.id, {
      enabled: true,
      baseUrl: credentials.server,
      notebookId: usable ? current.notebookId : "",
      // 对上过云端的笔记本沿用它的加密方式：重新接入不能把加密的变成明文上传。
      cryptoMode: current.notebookId !== "" && (usable || current.cryptoMode === "user-key") ? current.cryptoMode : cryptoMode,
      accountRef: credentials.accountId,
    });
  }
  if (updated) reattachIfCurrent(updated, normalizeSyncConfig(updated.sync).notebookId !== current.notebookId);
  if (updated && currentRecord?.id === updated.id && !enabled) setUnsavedEditKeeper(null);
  return updated;
}

/** 改的是正打开的那个：立刻按新配置重新接上（关掉就停）。`rebound` = 换了云端笔记本，旧的状态与概要（含冲突清单）不再属于它。 */
function reattachIfCurrent(updated: WorkspaceRecord, rebound: boolean): void {
  if (currentRecord?.id !== updated.id) return;
  currentRecord = updated;
  if (rebound) {
    clearStatus();
    clearRoundSummary();
  }
  void startBinding();
}

/**
 * 用户点了「重新上传为新笔记本」/「上传到当前账号」：放弃旧的云端 id，在当前账号下新建一个并接上。
 *
 * 云端已有同名笔记本时（多半是另一台设备先重新上传了）先由 `confirmMerge` 问用户要不要合并，
 * 不同意就什么都不做，返回 false。旧账本、游标、待处理冲突都按云端 id 记，换了 id 就不会带过来。
 */
export async function rebindWorkspace(record: WorkspaceRecord, confirmMerge: (existing: NotebookSummary) => Promise<boolean>): Promise<boolean> {
  const credentials = currentCredentials();
  if (!credentials) throw new Error("还没有登录同步账号");
  const existing = await findSameNameNotebook(workspaceDisplayName(record));
  if (existing && !(await confirmMerge(existing))) return false;
  const sync = await resolveRemoteNotebook(
    record,
    { enabled: true, baseUrl: credentials.server, notebookId: "", cryptoMode: normalizeSyncConfig(record.sync).cryptoMode, accountRef: credentials.accountId },
    onBindingLog,
    existing,
  );
  reattachIfCurrent({ ...record, sync }, true);
  return true;
}

/** 把一个本机笔记本绑到指定的云端笔记本（「下载到本机」用）。 */
export function bindWorkspaceToRemote(record: WorkspaceRecord, notebook: NotebookSummary): WorkspaceRecord | null {
  const credentials = currentCredentials();
  if (!credentials) throw new Error("还没有登录同步账号");
  return updateWorkspaceSync(record.id, {
    enabled: true,
    baseUrl: credentials.server,
    notebookId: notebook.notebookId,
    cryptoMode: notebook.cryptoMode,
    accountRef: credentials.accountId,
  });
}

/*
 * ★ 开发时这个模块**不许热替换**，改了就整页刷新。
 *
 * 它是有状态的：绑定、调度器、定时器、和服务器之间那条长连接都挂在模块级变量上。Vite 热替换会
 * 执行一份**新的**模块，而旧的那份（正在跑的同步循环）原样留着 —— App / 设置页改用新那份的
 * store，同步却还在旧那份里跑旧代码。真机踩过：加了「最近同步」之后同步照常，记录却一条都没有。
 * 自己接住更新（这样同步层的改动不会冒泡成 App 的热替换），然后整页刷新。生产构建里没有 `import.meta.hot`。
 */
if (import.meta.hot) {
  import.meta.hot.accept(() => {
    window.location.reload();
  });
}
