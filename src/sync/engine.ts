/**
 * `SyncEngine` —— **一次同步**的编排。
 *
 * ## 它做什么、不做什么
 *
 * | 做 | 不做（明确交给别人） |
 * | --- | --- |
 * | 三方 diff（账本 + 本地现状 + 远端树） | **决定谁赢** —— 两边都改就**列出**，由用户裁决（§6.1 L2） |
 * | 按计划调 provider（`tree`/`changes`/`read`/`put`/`delete`/`checkpoint`） | 读写本地文件（由 `deps` 提供的回调做） |
 * | 记账本（`localHash`/`remoteHash`/`rev`） | 落盘账本、刷新 UI（由调用方做，见 `onApplied`） |
 * | 删除保护阈值、`truncated` 挂起 | 产生任何**同步语义**以外的协议（红线 2） |
 *
 * ## 红线 2 在这里怎么体现
 *
 * **引擎不产生任何版本语义**：`rev` 是 provider 给的、游标是 provider 给的、冲突判定靠
 * **标识比较**。它没有「自增版本号」、没有「谁赢的算法」、没有「检查点自建格式」。
 * 换句话说：把 provider 换成真 CouchDB 之后，**这个文件一个字都不用改**。
 *
 * ## 为什么 `resolveConflicts` 不是「自动合并」
 *
 * §6.1 明确裁决：**默认只报不猜**。自动合并（行级三方合并）只在「纯文本 + 用户显式点击」
 * 时才允许，**绝不默认开启、绝不后台自动执行**。所以引擎的默认行为是：把两边的标识都留下，
 * 交给上层弹对话框。本文件里没有任何「猜」的分支。
 *
 * ## E2EE 无关性
 *
 * 引擎只比较**标识字符串**：明文模式是内容 sha256，E2EE 是 `ehash`。
 * 所以 P4 上 E2EE 时，这个文件**不需要改动** —— 变的只是 `deps.hashOf` 与 `deps.didOf`。
 * 这也是「E2EE 放 P4 不会造成迁移」的结构性原因（§9 末段）。
 */

import { findCaseFoldCollisions } from "../../shared/paths";
import { assertSafeRelative } from "../fs/paths";
import {
  applyRestores,
  guardDeletions,
  needsFullTreeForRestore,
  pendingPullPaths,
  planPendingPulls,
  settlePendingDeletions,
} from "./deletionGuard";
import { applyTruncationGuard, planPull, planPush, type BaselineLike, type PullPlan } from "./diff";
import {
  diskSpeller,
  findCaseRenames,
  foldersToAlign,
  pruneDiskPaths,
  recordCarriedFiles,
  remoteIdFromLedger,
  toLedgerPaths,
  type CaseRename,
  type CaseRenameView,
} from "./caseRename";
import type { ConflictKind } from "./conflicts";
import { recheckConflict } from "./conflictRecheck";
import { isSameUpToFormatting } from "./textDiff";
import { isItemError, itemFailure, SyncRoundError, type ItemFailure } from "./itemFailures";
import {
  clearPendingPush,
  confirmPendingPush,
  forgetPendingPush,
  isOwnPendingPush,
  notePendingPush,
  settlePendingPushes,
} from "./pendingPush";
import { renamePath, type SyncLedger } from "./state";
import {
  SyncProviderError,
  type ProviderPutInput,
  type ProviderPutOutcome,
  type ProviderReadResult,
  type ProviderTreeEntry,
  type SyncProvider,
} from "./provider-types";

/** 引擎读到的一条本地文件。 */
export interface EngineLocalFile {
  path: string;
  hash: string;
  bytes: number;
}

interface LocalScan {
  files: EngineLocalFile[];
  unreadable: { path: string; message: string }[];
  /** 在盘上、但读不出来的文件：不推也不拉，更不能当成「删了」。 */
  failed: ItemFailure[];
}

/**
 * 引擎的外部依赖。**就这么几个回调** —— 引擎不 import `library.ts`，也不 import 任何后端。
 *
 * 这条边界是有意的：`src/data/library.ts` 有 3500 行、牵着 React store 与一堆状态；
 * 引擎要是 import 它，就没法在 node 里跑纯用例了。
 */
export interface SyncEngineDeps {
  /** 扫本地文件（跳过同步范围之外的 —— 判定在 `ignore.ts`，引擎不重复实现）。 */
  listLocal: () => Promise<EngineLocalFile[]>;
  /**
   * 同 `listLocal`，但**如实报告读不到的目录**（H3）。
   *
   * 没给它 = 「这一轮扫全了」。给了而且 `unreadable` 非空时，引擎会**挂起推送侧的删除推断**：
   * 一个被占用/无权限的子目录不该让整棵子树的文件被当成「用户删了」推成远端墓碑。
   */
  listLocalDetailed?: () => Promise<{
    files: EngineLocalFile[];
    unreadable: { path: string; message: string }[];
    /** 列得到、但读不出来的文件（`listLocal` 里没有它们）。 */
    failed?: ItemFailure[];
  }>;
  /** 算一条本地内容的内容标识（明文 sha256 / E2EE 的 `ehash`）。 */
  hashOf: (bytes: Uint8Array) => Promise<string>;
  /** `path → did`。明文模式 = `idForPath`；E2EE = 用 `idKey` 算 HMAC。**引擎不反解 did。** */
  didOf: (path: string) => string;
  /**
   * **已知路径**（= 本轮本地扫描结果 ∪ 账本里记着的路径 ∪ pathMap）。
   *
   * 引擎靠它把「远端树里的 did」翻回本机路径。**为什么必须由调用方给**：
   * 只有调用方知道本地文件系统与账本里有什么；而 E2EE 下 did **不可逆**（HMAC），
   * 所以「反查」只能靠「把所有已知路径各算一次 did」。
   *
   * `localPaths` 是本轮**已经扫描过**的本地路径。引擎把它传进来，是为了让调用方
   * 直接并入账本与 pathMap，而**不要再为 knownPaths 列一次目录**。
   *
   * ⚠️ 这个回调的**存在本身**是一条纪律：引擎绝不会凭一个陌生的 did 去**猜**路径，
   * 更不会因此把文件写到盘上 —— 认不出来的 did 只如实报进 `unknownDids`，交给上层处置。
   */
  knownPaths: (localPaths: readonly string[]) => Promise<string[]>;
  /**
   * 这条路径是不是被忽略（`.gitignore` / 内置集；判定在 `ignore.ts`，引擎不重复实现）。
   *
   * ★ **忽略 = 该路径在同步里双向不存在**（红线 8）：不 push、不 pull、不删除、不进 diff。
   * 引擎用它对齐**三个**输入视图（本地扫描 / 账本 / 远端树）——只过滤其中一个是不够的：
   * 只过滤本地扫描，账本里那条就会变成「用户删了它」（H2 的成因）。
   */
  isIgnored?: (path: string) => boolean;
  /** 读本地一条的原始字节（**要发出去的**那一版：E2EE 下是密文）。 */
  readLocal: (path: string) => Promise<Uint8Array>;
  /**
   * 读本地一条的**明文**（E2EE 下磁盘上本来就是明文；明文模式与 `readLocal` 相同）。
   *
   * 只给「给人看 / 给人比」的场合用（冲突预览、「仅格式不同」判定）。没给就退回 `readLocal`。
   */
  readLocalPlain?: (path: string) => Promise<Uint8Array>;
  /**
   * 把**远端**字节解成明文（E2EE 时解密；明文模式直通）。没给就当作已是明文。
   *
   * ⚠️ 需要 `did`：内容加密的 AAD 是 `(did, notebookId)`。
   */
  decodeRemote?: (did: string, bytes: Uint8Array) => Uint8Array;
  /**
   * 把远端一条写到本地（**只写盘，不记账**）。
   *
   * `expected` = 做决定时本机那一份的内容标识（`null` = 当时没有这个文件）。磁盘上已经不是它
   * ⇒ **一个字节都不写**，返回 `applied: false`，由调用方列为冲突：那是用户刚保存的内容。
   *
   * 返回的 `hash` 按**写下去的那份明文**算，与 `listLocal` 同一基准，记基线就用它。
   * 不要写完再读磁盘算：读到的可能是用户紧接着又保存的那一版，记成基线后它永远不会被推送；
   * 也不要拿 `hashOf(provider 给来的字节)`：E2EE 下那是密文的标识。
   */
  writeLocal: (path: string, bytes: Uint8Array, expected: string | null) => Promise<{ applied: true; hash: string } | LocalChanged>;
  /** 删本地一条（远端已确认删除）。`expected` 同 `writeLocal`；文件已经不在算删成功。 */
  removeLocal: (path: string, expected: string | null) => Promise<{ applied: true } | LocalChanged>;
  /** 冲突裁决前，把将被放弃的那一份**明文**存进这条路径的历史；存不上就抛。引擎自己不用它。 */
  saveDiscarded?: (path: string, plain: Uint8Array) => Promise<void>;
  /**
   * 本机的一条改成**只差大小写**的另一个名字（见 `caseRename.ts`）。
   * 没给 = 这个后端做不到，这种改名按大小写碰撞列出来。
   */
  renameLocalCase?: (from: string, to: string) => Promise<void>;
  /** 磁盘上已有的目录若只与 `dir` 差大小写，就改成 `dir` 的写法。 */
  alignLocalFolderCase?: (dir: string) => Promise<void>;
  /** 日志（结构化字段，便于控制台统计）。 */
  log?: (kind: SyncLogEvent["kind"], detail: SyncLogEvent["detail"]) => void;
}

/** 写盘 / 删盘前发现本机已经不是预期的那一版：磁盘没有动。 */
export interface LocalChanged {
  applied: false;
  /** 磁盘上此刻的内容标识；`null` = 文件已经不在了。 */
  currentHash: string | null;
}

export interface SyncLogEvent {
  kind: "tree" | "changes" | "push" | "pull" | "delete" | "conflict" | "guard" | "checkpoint" | "error";
  detail: Record<string, string | number | boolean | null>;
}

/** 引擎交给上层的一条冲突（**只报不猜**）。 */
export interface EngineConflict {
  path: string;
  kind: ConflictKind;
  localId: string | null;
  remoteId: string | null;
}

/** 一条被服务端拒收的推送（413）：这一条没上去，其它照常。 */
export interface RejectedPush {
  path: string;
  /** 本地那一版的内容标识（调用方据此判断「改过之后值得再试」）。 */
  hash: string;
  /** `quota` = 空间配额满了；`too-large` = 单个文件超过服务器上限。 */
  reason: "quota" | "too-large";
  /** 服务端给的原话（「空间已满：已用 …」）。 */
  message: string;
}

export interface SyncOnceResult {
  /** 本地改了、远端没改 → 已推上去。 */
  pushed: number;
  /** 本地删了 → 已在远端留下墓碑。 */
  remoteDeleted: number;
  /** 远端改了、本地没改 → 已拉到本地。 */
  pulled: number;
  /** `put` 时 CAS 对不上（远端在我们列树之后前进了）→ 列为冲突。 */
  pushConflicts: EngineConflict[];
  /** 三方 diff 判出的冲突（两边都改且内容不同）→ **不动**，列出。 */
  conflicts: EngineConflict[];
  /** 已删本地 + 远端墓碑的条数。 */
  deleted: number;
  /** 因 `truncated`（树没列全）而**挂起**的删除。**绝不静默丢弃。** */
  suspendedDeletes: string[];
  /**
   * 远端树**仍然没取全**（翻页到头也没拿到 `truncated: false`）。
   *
   * 正常应当是 `false`：`fetchWholeTree()` 会一直翻页。为 `true` 说明
   * 服务端分页异常（`startKey` 不前进 / 超过 `TREE_MAX_PAGES`），
   * 此时删除被挂起，UI **必须**把这件事说出来 —— 否则用户看到的是
   * 「同步成功，但删掉的笔记又回来了」。
   */
  treeTruncated: boolean;
  /** 删除保护拦下的条数（>0 表示这次一条都没删，并把原因放在 `deletionGuardMessage`）。 */
  blockedDeletes: number;
  deletionGuardMessage: string | null;
  /** 这一轮本地扫描**没扫全**（有目录读不到）⇒ 推送侧删除已挂起（H3）。 */
  scanIncomplete: boolean;
  /** 因扫描不完整而**挂起**的推送侧删除（与 `suspendedDeletes` 对称：一个是远端树不全，一个是本地扫不全）。 */
  suspendedPushDeletes: string[];
  /** 远端说游标过期 ⇒ 这次走的是全树比对（`planPush`/`planPull` 本来就是全树比对）。 */
  resynced: boolean;
  /**
   * 这一轮**具体动了哪些路径**（给「设置 → 同步 → 最近同步」看：点开一条记录能看到是哪几篇）。
   * 计数仍以上面的 `pushed` / `pulled` / `deleted` / `remoteDeleted` 为准；这几张单子只是明细。
   * 可选：手写的结果（测试替身）可以不带。
   */
  pushedPaths?: string[];
  pulledPaths?: string[];
  /** 远端删了 ⇒ 本机跟着删掉的。 */
  deletedPaths?: string[];
  /** 本机删了 ⇒ 在远端留下墓碑的。 */
  remoteDeletedPaths?: string[];
  /**
   * 服务端拒收（413）的推送：空间满了 / 单个文件太大。**只跳过这一条**，其它照常推；
   * 账本不动，所以条件变了（删了东西腾出空间、文件改小了）之后会自然重试。
   * 也包括调用方经 `skipPush` 要求这一轮先别推的（它们上一轮刚被拒过）。
   */
  rejectedPushes?: RejectedPush[];
  /**
   * 这一轮没同步成的单个文件（见 `itemFailures.ts`）；其它文件照常。
   * 里面有没完成的拉取或删除时，`checkpoint` 为 `null`：游标不前进，下一轮还会看到它们。
   */
  failures?: ItemFailure[];
  /** 引擎更新后的账本（调用方负责落盘）。 */
  ledger: SyncLedger;
  /** 本次同步里**本地发生了变化的路径** → 交给 `applyExternalPaths()` 刷 UI。 */
  appliedPaths: string[];
  /**
   * 远端树里**认不出**的 did（本机映射里没有它）。
   *
   * 引擎**不猜路径**、更不会因此写盘。E2EE 下这是「新设备还没重建 `did ↔ path` 映射」
   * 的信号：上层应当做一次全树解密重建（§10.2「新设备导入账号密钥」那一行）。
   * 明文模式下它基本不会出现（did 可逆）。
   */
  unknownDids: string[];
  /**
   * 交到远端的检查点（`_local/device-<deviceId>`），也是下一轮的 `since`：本轮**开始时**的游标。
   * `null` 表示这次没提（远端没给游标，或者提交失败，见 `checkpointError`）。
   */
  checkpoint: string | null;
  /**
   * 提交检查点失败的原因。文件和账本都已经处理完，只有「拉到哪了」没记上：
   * 调用方照常刷新界面、写账本，然后把它当成这一轮的同步错误报出来（见 `runner.ts`）。
   */
  checkpointError?: unknown;
}

export interface SyncOnceInput {
  provider: SyncProvider;
  ledger: SyncLedger;
  deps: SyncEngineDeps;
  /**
   * **每一页**列树的最大条数（不是「本次同步最多看多少条」）。
   *
   * ⚠️ 语义在 P0 修复里改过：以前它是「列一次树的上限」，而引擎**只列一次**
   * ⇒ 远端超过该值（服务端默认 500）时，后面的文档**永远不会被看到**。
   * 现在它是分页大小，引擎会一直翻到 `truncated === false`。
   */
  maxFiles?: number;
  /**
   * 同时在飞的请求数。默认 4。
   *
   * 每篇笔记是一个独立 HTTP 请求，串行下一次往返（实测本机到远端 p50 ≈ 190ms）
   * 就是吞吐上限；所以并发要能盖住往返延迟。但**不能无限开**：
   * 速率由 `HttpTransport` 的令牌桶控制（默认 12 请求/秒），并发只是让
   * 「在飞的请求」填满这个速率 —— 开太大只会把请求堆在限速器前面空等。
   */
  concurrency?: number;
  /**
   * **远端自上轮以来没有任何变化**（调用方已经用 `changes({since})` 问过，结果为空）。
   *
   * 为真时引擎**完全不列树**、也**不做拉取计划** —— 只把本地改动推上去。
   * 这是增量同步省下来的那一步：远端没动时，一次同步只剩「本地扫描 + 可能的推送」。
   *
   * ⚠️ 它必须由**真的查过 `changes` 且结果为空**的调用方给（`syncOnceIncremental`），
   * 不能凭「我上次刚同步过」猜 —— 猜错的方向是**漏拉**，那是数据丢失。
   */
  remoteUnchanged?: boolean;
  /** `changes` 回来的游标（= 本轮开始时的位置），直接当这一轮的检查点。 */
  cursorHint?: string | null;
  /**
   * **变更驱动**：只拿这一批「远端变了的路径」去比对，不列整棵树。
   *
   * `hash === null` = 远端**显式**删了它（`changes` 里的 `op: delete`）。
   * 传了它之后，引擎会拿账本里「没变的那些」拼出一棵**等价于整树**的树
   * （见 `buildPartialTree`），于是 `planPull` 一行都不用改 ——
   * 删除推断只可能落在「远端明确说删了」的那些路径上（§6.4 规则 7）。
   *
   * 拿不到完整信息时（did 反查不出路径 / 缺内容标识 / 变更太多）**不要**用它，
   * 让调用方退回 `fetchWholeTree()`。
   */
  partialRemote?: { path: string; hash: string | null }[];
  /** 当前时间（测试可注入，让账本里的 `syncedAt` 确定）。 */
  now?: () => number;
  /**
   * 逐文件进度（规划完成后 total 才确定；推/拉/删每完成一项回调一次）。
   * 给 UI 画进度条用 —— 第一轮全量同步几百个文件，没有它界面就是黑箱。
   */
  onProgress?: (progress: { done: number; total: number }) => void;
  /**
   * 这一轮先别推的条目（返回被拒的原因与原话；返回 null = 照常推）。
   *
   * 给「上一轮刚被服务端 413 拒过、内容也没变」的文件用：再推一遍只会把同样的字节
   * 再传一次、换来同一个 413（一个 40 MB 的附件每次同步都重传一遍）。
   */
  skipPush?: (path: string, hash: string) => { reason: RejectedPush["reason"] | "refused"; message: string } | null;
  /**
   * 把账本**立刻**落盘，写完才 resolve；写不进去就 reject（这一轮随之中止，一个字节都不推）。
   *
   * 引擎在发推送请求之前调一次：要发的是哪一版必须先记到盘上，见 `pendingPush.ts`。
   * 不给 = 调用方不落盘（纯内存的用例）。
   */
  persistLedger?: () => Promise<void>;
}

/** 扫描一次本地工作区；忽略过滤与 `listLocal` 的契约一致。 */
async function scanLocal(deps: SyncEngineDeps): Promise<LocalScan> {
  const scan = deps.listLocalDetailed === undefined
    ? { files: await deps.listLocal(), unreadable: [], failed: [] }
    : await deps.listLocalDetailed();
  const isIgnored = deps.isIgnored ?? (() => false);
  return {
    files: scan.files.filter((file) => !isIgnored(file.path)),
    unreadable: scan.unreadable,
    failed: scan.failed ?? [],
  };
}

/** 扫描结果换成账本里的名字（只有目录大小写可能不同，见 `caseRename.ts` 的 `diskPaths`）。 */
function nameLocal(ledger: SyncLedger, scan: LocalScan): { localFiles: EngineLocalFile[]; unreadableFiles: Set<string> } {
  const named = toLedgerPaths<{ path: string }>(ledger, [...scan.files, ...scan.failed]);
  return {
    localFiles: scan.files.map((file, index) => ({ ...file, path: named[index]!.path })),
    unreadableFiles: new Set(named.slice(scan.files.length).map((item) => item.path)),
  };
}

/** 折叠碰撞组里的**每一条**路径。改名是用户的事，这里只负责把整组隔离。 */
function caseFoldCollisionPaths(paths: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const collision of findCaseFoldCollisions(paths)) {
    out.add(collision.a);
    out.add(collision.b);
  }
  return out;
}

/** 合并两份拉取计划；同一路径以先出现的那份为准。 */
function mergePullPlans(primary: PullPlan, extra: PullPlan): PullPlan {
  const downloads = new Map(primary.download.map((item) => [item.path, item]));
  for (const item of extra.download) if (!downloads.has(item.path)) downloads.set(item.path, item);
  const inSync = new Map((primary.inSync ?? []).map((item) => [item.path, item]));
  for (const item of extra.inSync ?? []) if (!inSync.has(item.path)) inSync.set(item.path, item);
  const removeLocal = [...new Set([...primary.removeLocal, ...extra.removeLocal])];
  const conflicts = new Map(primary.conflicts.map((item) => [item.path, item]));
  for (const item of extra.conflicts) if (!conflicts.has(item.path)) conflicts.set(item.path, item);
  return {
    download: [...downloads.values()],
    ...(inSync.size > 0 ? { inSync: [...inSync.values()] } : {}),
    removeLocal,
    conflicts: [...conflicts.values()],
  };
}

/**
 * 跑**一次**同步。
 *
 * 顺序刻意是「先算完全部计划 → 再动远端」：
 * 1. `listLocal` + `tree` 两次读取；
 * 2. `planPull`（避免做会白做的推送）；
 * 3. 执行推送、拉取、删除；
 * 4. 提交检查点。
 *
 * 任一步抛异常都**不会**留下半个账本 —— 账本是最后整体返回的，调用方拿不到返回值就不会落盘。
 * 但**已经写下去的远端数据不会回滚**（那是 CouchDB 的 revision tree 的职责：多一个
 * leaf 不算丢数据，§6.1 L1）。这一点如实记下：引擎不假装自己有事务。
 */
export async function syncOnce(input: SyncOnceInput): Promise<SyncOnceResult> {
  return syncOnceWithScan(input, await scanLocal(input.deps));
}

async function syncOnceWithScan(input: SyncOnceInput, scan: LocalScan): Promise<SyncOnceResult> {
  const { provider, deps } = input;
  const now = input.now ?? (() => Date.now());
  const ledger = input.ledger;
  const log = deps.log ?? (() => undefined);

  /*
   * ★ 忽略路径在引擎里**双向不存在**（红线 8）。
   * 三个视图都要过滤：本地扫描、账本、远端树。少过滤一个就会出现
   * 「账本有、扫描没有 ⇒ 推墓碑」或「远端有、本地忽略 ⇒ 又拉下来写盘」。
   */
  const isIgnored = deps.isIgnored ?? (() => false);
  const ignoreCache = new Map<string, boolean>();
  const ignored = (path: string): boolean => {
    let value = ignoreCache.get(path);
    if (value === undefined) {
      value = isIgnored(path);
      ignoreCache.set(path, value);
    }
    return value;
  };
  /** 这一轮**没扫全**（有目录读不到）⇒ 禁止推断删除（H3）。 */
  let scanIncomplete = scan.unreadable.length > 0;
  /** 磁盘上的真名；`localFiles` 则是账本里的名字，两者只在目录大小写上可能不同（见 `diskPaths`）。 */
  let onDisk = new Set([...scan.files, ...scan.failed].map((file) => file.path));
  if (!scanIncomplete) pruneDiskPaths(ledger, onDisk);
  let { localFiles, unreadableFiles } = nameLocal(ledger, scan);
  let localByPath = new Map(localFiles.map((file) => [file.path, file]));
  /** 这一轮没同步成的单个文件；有拉取 / 删除没完成时游标不前进。 */
  let failures: ItemFailure[] = [...scan.failed];
  let pullIncomplete = false;
  /** 单条失败记进清单、接着做别的；影响全部文件的错误原样往上抛。 */
  const failItem = (path: string, stage: ItemFailure["stage"], error: unknown, hash?: string): void => {
    if (!isItemError(error)) throw error;
    failures.push(itemFailure(path, stage, error, hash));
    if (stage === "pull" || stage === "delete-local") pullIncomplete = true;
    log("error", { path, stage, message: error instanceof Error ? error.message : String(error) });
    finishOne();
  };
  const persistLedger = async (): Promise<void> => {
    try {
      await input.persistLedger?.();
    } catch (error) {
      throw new SyncRoundError(error);
    }
  };

  /*
   * ★ **旧版本留下的删除墓碑**：`imported: true` + `localHash: null` + 本地没有、也没挂冲突。
   *
   * 旧引擎删完远端之后把这种条目留在账本里（见下面「推送删除」处的说明），于是它们每一轮都被
   * 判成「本地删了」再 DELETE 一次。新引擎删完就去掉条目，但已有账本里的存货要在这里清 ——
   * 不能指望「再 DELETE 一次、收到 410 再去掉」：存货多于删除保护阈值时整批会被拦下，
   * 永远清不掉，还会挂一条「要删除 N 个文件，请确认」的假提示。
   *
   * 为什么直接去掉是安全的：`localHash: null` 说明本机从没记下过它的内容，本地也确实没有它，
   * 所以既没有「本地删除」要推，也没有本地内容会丢。远端若还有它（别的设备后来又建了），
   * 去掉之后 `planPull` 按「远端新增」拉下来，正是想要的结果。
   * 本地没扫全时不动（读不到的目录里可能正躺着它）；放在拼增量树之前，免得墓碑被当成「远端还在」。
   */
  for (const [path, file] of Object.entries(ledger.files)) {
    if (file.imported && file.localHash === null && file.pendingConflict === undefined && !localByPath.has(path) && !unreadableFiles.has(path) && !ignored(path) && !scanIncomplete) {
      delete ledger.files[path];
    }
  }

  /*
   * ★★ P0：列树**必须翻页取完**（这条以前是缺的，是最严重的多设备缺陷）。
   *
   * 服务端 `/v1/tree` 有分页上限（`clampLimit`，默认 500、最大 2000），超出时
   * 返回 `truncated: true`。旧实现只列**一页**就把结果当成整棵树，于是：
   *   - 远端文档数 > 一页时，新设备只拿到前 500 条，**剩下的永远不会来**
   *     （下一轮列树还是同一条页首，判「没变化」，于是永远不下载）；
   *   - `truncated` 还会让 `applyTruncationGuard()` **挂起全部删除**，
   *     所以「删除不传播」是恒定的，不是偶发。
   *
   * 实测（555 篇的笔记本、全新空目录、只改这一处）：修复前 `pulled: 499`，
   * 修复后 `pulled: 555`。所以这不是「优化」，是**正确性**。
   */
  const remoteUnchanged = input.remoteUnchanged === true;
  /*
   * 三条路，从最省到最稳：
   * 1. 远端一条都没变 → 不列树（`remoteUnchanged`）；
   * 2. 变了但不多、而且都认得出 → 只按变更比对（`partialRemote`）；
   * 3. 其余情况 → 老老实实翻页列整棵树。
   */
  const partial = input.remoteUnchanged === true || input.partialRemote === undefined
    ? null
    : buildPartialTree(input.partialRemote, ledger, deps.didOf);
  const tree = remoteUnchanged
    ? { entries: [] as ProviderTreeEntry[], truncated: false, cursor: input.cursorHint ?? null }
    : partial !== null
      ? partial
      : await fetchWholeTree(provider, input.maxFiles);
  log("tree", {
    entries: tree.entries.length,
    truncated: tree.truncated,
    skipped: remoteUnchanged,
    partial: partial !== null,
  });

  /*
   * ## `did → path` 的反查表**必须**由「已知路径 ∪ 本地扫描结果」现算
   *
   * 第一版这里犯了错：只拿 `ledger.bids` 建表。**新设备**（或刚加了同步的笔记本）账本
   * 是空的，于是远端树里每一个 did 都反查不到 → 退化成「远端全是新增、本地也全是新增」
   * → 两边各写一份、互不可见。测试当场抓到了（`pulled` 期望 1 实得 0）。
   *
   * 正确的来源是**本轮已扫描的本地路径**加上**调用方并进来的账本 / pathMap**。
   * E2EE 下 did 不可逆（HMAC），所以「反查」本质上就是「把所有已知路径各算一次 did」——
   * 没有别的办法，也不该有别的东西。
   */
  const knownPaths = await deps.knownPaths(localFiles.map((file) => file.path));
  const didIndex = new Map<string, string>();
  for (const path of knownPaths) {
    const did = deps.didOf(path);
    if (!didIndex.has(did)) didIndex.set(did, path);
  }
  for (const file of localFiles) {
    const did = deps.didOf(file.path);
    if (!didIndex.has(did)) didIndex.set(did, file.path);
  }

  /*
   * 远端树按 **path** 参与 diff。`did → path` 有**两个**来源，按可靠性排序：
   *
   * 1. **本机已知路径**（`knownPaths ∪ 本地扫描`）—— 靠「把已知路径各算一次 did」反查。
   *    这是唯一在 E2EE 下也成立的办法。
   * 2. **provider 带回来的 `path`**（仅明文模式）—— 新设备/刚开同步时本机一个路径都没有，
   *    只靠第 1 条会把整棵树判成「认不出来」→ 两边各写一份、互不可见。
   *    明文模式下 `did` 是可逆的，所以服务端本来就看得见路径（§3.3），带回来没有额外泄露。
   *
   * 拿到的明文路径**必须过 `assertSafeRelative`**：它来自网络，不能因为「provider 说它安全」
   * 就直接拿去写盘（防一个被攻破/写错的服务端把文件写到库外）。
   *
   * `truncated` **必须**一路带下去（§6.4 规则 1）。
   */
  const unknownDids: string[] = [];
  const remoteEntries: { path: string; hash: string; rev: string; size?: number }[] = [];
  const rejectedPaths: string[] = [];
  for (const entry of tree.entries) {
    // `m:` 是元记录（加密笔记本的文件名对照表），不是文件：不进 diff，也不算「认不出来」。
    if (isMetaDid(entry.did)) continue;
    let path = didIndex.get(entry.did);
    if (path === undefined && entry.path !== undefined) {
      try {
        path = assertSafeRelative(entry.path);
      } catch {
        rejectedPaths.push(entry.path);
        continue;
      }
    }
    if (path === undefined) {
      // 认不出来的 did：**不猜路径**，如实报出（E2EE 下这是「本机映射还没重建」的信号）。
      unknownDids.push(entry.did);
      continue;
    }
    if (ignored(path)) continue; // 忽略路径不进远端视图（否则会被当成「远端新增」拉下来）
    // `rev` / `size` 给后面用：前者记账，后者决定这一条走批量还是单独取（大文件别塞进批量）。
    remoteEntries.push({ path, hash: entry.hash, rev: entry.rev, ...(entry.size === undefined ? {} : { size: entry.size }) });
  }
  if (unknownDids.length > 0) log("tree", { unknownDids: unknownDids.length });
  if (rejectedPaths.length > 0) log("tree", { rejectedPaths: rejectedPaths.length });
  const remoteTree = { truncated: tree.truncated, entries: remoteEntries };
  const treeEntryByPath = new Map(remoteTree.entries.map((entry) => [entry.path, entry]));

  // 上一轮推成功了但没等到确认的，先按成功记账（见 `pendingPush.ts`）；必须在算任何计划之前。
  const settledPushes = settlePendingPushes(ledger, treeEntryByPath, {
    now: now(),
    allocateBid: (path) => allocateBid(ledger, path),
    ignored,
  });
  if (settledPushes.length > 0) log("push", { confirmedLate: settledPushes.length });

  /*
   * ★ 折叠碰撞是**落盘之前的硬闸门**，不是普通的“两边都改”。
   *
   * macOS / Windows 的磁盘把 `README.md` 与 `readme.md` 指向同一个物理文件；
   * 若逐条拉取，后一条会覆盖前一条，而账本仍会留下两条。检测必须同时看远端树、
   * 本地扫描与账本：任一侧单独看都可能漏掉。
   *
   * 改名完成后的旧占位不再代表任何现存文件时，先清掉它；否则它会在账本里
   * 与改名后的另一条继续“碰撞”，让冲突永远解不开。
   */
  const remoteFullyKnown = !remoteUnchanged && partial === null;
  for (const [path, file] of Object.entries(ledger.files)) {
    const pending = file.pendingConflict;
    if (pending?.kind !== "case-fold-collision") continue;
    if (localByPath.has(path) || treeEntryByPath.has(path)) continue;
    // `remoteUnchanged` 没有树可看，只能信冲突发现时记下的远端身份：
    // `remoteId === null` 才说明它当时只存在于本地。
    const remoteAbsenceKnown = (remoteFullyKnown && !tree.truncated) || (remoteUnchanged && remoteIdFromLedger(file) === null);
    if (remoteAbsenceKnown) delete ledger.files[path];
  }

  /*
   * ★ **只改大小写的改名不是碰撞**（判据见 `caseRename.ts`）。
   *
   * 1. 别的设备改了名：先让本机文件和账本跟着改名，再重新扫描 —— 后面的计划只看改名之后的样子，
   *    于是「顺带改了内容」「本机还有没推的修改」都落回普通的单边 / 两边修改；
   * 2. 本机改了名：记进 `localRenames`，推送时先删远端旧名、再推新名。
   */
  const caseView = (): CaseRenameView => ({
    local: new Set([...localByPath.keys(), ...unreadableFiles]),
    remote: remoteUnchanged
      ? new Map(Object.entries(ledger.files).flatMap(([path, file]) => {
          const id = remoteIdFromLedger(file);
          return id === null ? [] : [[path, id] as const];
        }))
      : new Map(remoteTree.entries.map((entry) => [entry.path, entry.hash])),
    remoteComplete: !tree.truncated,
    localComplete: !scanIncomplete,
    ignored,
  });
  let caseRenames = findCaseRenames(ledger, caseView());
  const toFollow = deps.renameLocalCase === undefined ? [] : caseRenames.remote;
  const followed: CaseRename[] = [];
  /** 本机没改成名的：这一轮两个名字都不动，下一轮再试。 */
  const stalled: (CaseRename & { failure: ItemFailure })[] = [];
  /** 跟着改名之后，本机多出来和不见了的路径（目录整个改名时不止 `followed` 那几条）。 */
  const recasedPaths: string[] = [];
  /** 跟着改名的那几条在远端的标识：没列树的那一轮也要拿它判断内容有没有变。 */
  const followedRemoteIds = new Map<string, string>();
  if (toFollow.length > 0) {
    const before = onDisk;
    const remoteIds = caseView().remote;
    for (const { from, to } of toFollow) {
      try {
        await deps.renameLocalCase!(ledger.diskPaths?.[from] ?? from, to);
      } catch (error) {
        if (!isItemError(error)) throw error;
        stalled.push({ from, to, failure: itemFailure(to, "pull", error) });
        log("error", { path: to, stage: "pull", renamedFrom: from, message: error instanceof Error ? error.message : String(error) });
        continue;
      }
      followed.push({ from, to });
      followedRemoteIds.set(to, remoteIds.get(to)!);
      delete ledger.diskPaths?.[from];
      renamePath(ledger, from, to);
      delete ledger.files[to]!.pendingConflict;
      log("pull", { path: to, renamedFrom: from });
    }
    const rescan = await scanLocal(deps);
    scanIncomplete = rescan.unreadable.length > 0;
    onDisk = new Set([...rescan.files, ...rescan.failed].map((file) => file.path));
    recordCarriedFiles(ledger, before, onDisk);
    ({ localFiles, unreadableFiles } = nameLocal(ledger, rescan));
    failures = [...rescan.failed, ...stalled.map((item) => item.failure)];
    for (const { from, to } of stalled) {
      localFiles = localFiles.filter((file) => file.path !== from);
      unreadableFiles.add(from).add(to);
    }
    localByPath = new Map(localFiles.map((file) => [file.path, file]));
    recasedPaths.push(...[...before].filter((path) => !onDisk.has(path)), ...[...onDisk].filter((path) => !before.has(path)));
    caseRenames = findCaseRenames(ledger, caseView());
  }
  for (const { from, to } of caseRenames.settled) {
    followedRemoteIds.set(to, caseView().remote.get(to)!);
    renamePath(ledger, from, to);
    delete ledger.files[to]!.pendingConflict;
  }
  const spellOnDisk = diskSpeller(onDisk);
  for (const path of caseRenames.stale) delete ledger.files[path];
  /** 新名 → 旧名。 */
  const localRenames = new Map(caseRenames.local.map(({ from, to }) => [to, from]));
  for (const { from, to } of caseRenames.local) {
    delete ledger.files[from]!.pendingConflict;
    delete ledger.files[to]; // 以前误报碰撞时补的占位
  }

  const caseFoldPaths = caseFoldCollisionPaths([
    ...remoteTree.entries.map((entry) => entry.path),
    ...localFiles.map((file) => file.path),
    ...unreadableFiles,
    ...Object.keys(ledger.files).filter((path) => !ignored(path)),
  ]);
  // 没改成名的已经列在失败清单里，不再报成碰撞；以前就挂着碰撞的留着，那条记录是「远端有新名」的唯一依据。
  const notCollisions = [...caseRenames.local, ...stalled.filter(({ to }) => ledger.files[to] === undefined)];
  for (const { from, to } of notCollisions) {
    caseFoldPaths.delete(from);
    caseFoldPaths.delete(to);
  }

  /*
   * ★★ **还没裁决的冲突**（N1）：它们只该被"列出来"，绝不能被推/拉/删。
   *
   * 账本里的 `pendingConflict` 是上一轮（或更早）判出来的冲突。这里做两件事：
   * 1. 两边已经是同一份、或只剩一边有改动 ⇒ 去掉标记（判断见 `conflictRecheck.ts`）；
   * 2. 其余的仍然挂着，挡在推送之外。
   *
   * 日常几乎都是增量轮：只在全树轮判断的话，用户把两边改成一样之后冲突会一直挂着。
   */
  const remoteChanges = new Map((partial === null ? [] : input.partialRemote ?? []).map((item) => [item.path, item.hash]));
  const blockedPaths = new Set<string>();
  /** 这一轮解除的冲突里，远端还有的那些 → 远端那一版。 */
  const resolvedConflictRemote = new Map<string, string>(followedRemoteIds);
  for (const [path, file] of Object.entries(ledger.files)) {
    const pending = file.pendingConflict;
    if (pending === undefined) continue;
    if (pending.kind === "case-fold-collision") {
      // 碰撞是**路径集合**的事实，不看内容；仍在碰撞组里就一直挡住。
      if (caseFoldPaths.has(path)) {
        blockedPaths.add(path);
        continue;
      }
      // 用户改名/删除后集合已经变化：记在路径上的旧冲突自然解除，不靠内容碰巧改回。
      const placeholder = file.localHash === null && file.remoteHash === null && !localByPath.has(path);
      delete file.pendingConflict;
      // 冲突时新建的空占位不是真实基线；留着会让远端现存文件被误判成“本地删了”。
      if (placeholder) delete ledger.files[path];
      if (pending.remoteId !== null) resolvedConflictRemote.set(path, pending.remoteId);
      continue;
    }
    // 本机那份读不出来：不知道它现在是哪一版，冲突原样挂着。
    if (!unreadableFiles.has(path)) {
      const local = localByPath.get(path)?.hash ?? null;
      const entry = treeEntryByPath.get(path);
      const remote = remoteFullyKnown ? entry?.hash ?? null : remoteChanges.has(path) ? remoteChanges.get(path)! : pending.remoteId;
      const verdict = recheckConflict(file, { local, remote, fullTree: remoteFullyKnown });
      // 增量拼出来的树里，没变过的路径填的是账本基线，比远端旧：换成真正的那一版再往下算。
      if (verdict !== "pending" && entry !== undefined && remote !== null) entry.hash = remote;
      if (verdict === "identical") {
        file.localHash = local;
        file.remoteHash = remote;
        file.syncedAt = now();
        delete file.pendingConflict;
        continue;
      }
      if (verdict === "expired") {
        delete file.pendingConflict;
        // 没列树的那一轮不跑 `planPull`：远端那一版要靠这份子计划拉下来。
        if (!remoteFullyKnown && remote !== null) resolvedConflictRemote.set(path, remote);
        continue;
      }
      // 远端又变了、但仍是冲突：记新的那一版，否则下一轮会拿旧标识判断「两边一样了」。
      pending.remoteId = remote;
    }
    blockedPaths.add(path);
  }

  /*
   * 删除保护挂着的那些（`deletionGuard.ts`）：视图完整的一轮才执行「恢复」；
   * 远端已删、本机这会儿也没了的，两边一致，去掉就行，不算一次新的删除。
   */
  const viewIncomplete = scanIncomplete || tree.truncated;
  /** 这一轮在恢复的路径。 */
  let restoring: string[] = [];
  const confirmedDeletes = new Set((ledger.pendingDeletions ?? []).filter((item) => item.decision === "delete").map((item) => item.path));
  if (!viewIncomplete) {
    if (remoteFullyKnown) restoring = applyRestores(ledger);
    for (const path of pendingPullPaths(ledger)) {
      if (!localByPath.has(path) && !unreadableFiles.has(path) && !treeEntryByPath.has(path) && !ignored(path)) delete ledger.files[path];
    }
  }

  /*
   * 账本结构上已经满足 `BaselineLike`（`localHash` / `remoteHash` / `imported` 三个字段名相同，
   * 只是多带了 `bid` / `rev` / `syncedAt`）。这里做一次显式窄化，好处是 diff 那一层
   * **看不到** bid/rev —— 它只该关心「谁改没改」，不该有机会去动账本的其它字段。
   */
  /*
   * ⚠️ 这是**视图**，不是账本本身：被忽略的路径只是不参与这一轮的 diff，
   * 账本条目原样保留 —— 用户解除忽略后它们能自然恢复（不会丢 rev/CAS 依据）。
   */
  const baselineView: BaselineLike = {
    files: Object.fromEntries(Object.entries(ledger.files).filter(([path]) => !ignored(path))),
  };
  const rawPushPlan = planPush(baselineView, localFiles);
  /*
   * ★ 远端没变时**不跑 `planPull`**。
   *
   * 为什么不是「拿空树去跑」：`planPull` 把「树里没有」解释成「远端删了它」，
   * 空树会让它把账本里每一条都判成待删 —— 那是灾难。所以这里只重算挂着的那几条拉取删除
   * （上一轮就知道远端删了它们），没有挂着的就是一个空计划。
   */
  const rawPullPlan = remoteUnchanged
    ? planPendingPulls(ledger, localFiles, ignored)
    : planPull(baselineView, remoteTree, localFiles, {
        /*
         * ★ 拉取范围 = 推送范围（同步范围内的一切；忽略路径在上面已经滤掉）。
         * 默认的 `isMaterializable` 是 GitHub 通道的规矩，放在这里会让「推得上去、拉不下来、
         * 也进不了账本」的文件（.py / Dockerfile …）每一轮都撞一次 409 报假冲突。见 `planPull` 的说明。
         */
        pullable: () => true,
      });

  /*
   * `remoteUnchanged` / `partialRemote` 本来不会重新比较没变的远端路径；
   * 但冲突刚解除时，远端那一份可能正是被冲突挡下、从未落盘的。只对这批路径
   * 做一份小子计划：远端自上次同步未变时用冲突里记下的 `remoteId`，其余以当前树为准。
   */
  const resolvedConflictPlan = resolvedConflictRemote.size === 0 || (!remoteUnchanged && partial === null)
    ? null
    : (() => {
        const paths = new Set(resolvedConflictRemote.keys());
        const entries = [...resolvedConflictRemote].map(([path, pendingRemote]) => ({
          path,
          hash: treeEntryByPath.get(path)?.hash ?? pendingRemote,
        }));
        const files = Object.fromEntries(entries.flatMap(({ path }) => {
          const file = ledger.files[path];
          return file === undefined ? [] : [[path, file]];
        }));
        return planPull(
          { files },
          { truncated: false, entries },
          localFiles.filter((file) => paths.has(file.path)),
          { pullable: () => true },
        );
      })();
  const plannedPullPlan = resolvedConflictPlan === null ? rawPullPlan : mergePullPlans(rawPullPlan, resolvedConflictPlan);

  /*
   * 计划本身按路径独立计算；碰撞组必须**在计划与执行之间**统一剔除，不能只拦下载：
   * 同一组还可能同时出现在推送、删除和 `inSync` 里。这里保留计划形状，只摘掉整组路径。
   */
  const pushPlan = {
    added: rawPushPlan.added.filter((file) => !caseFoldPaths.has(file.path)),
    modified: rawPushPlan.modified.filter((file) => !caseFoldPaths.has(file.path)),
    // 读不出来 ≠ 删了。
    deleted: rawPushPlan.deleted.filter((path) => !caseFoldPaths.has(path) && !unreadableFiles.has(path)),
  };
  /*
   * 本机读不出来的文件，远端那边的变化也先放着：不知道本机这份改没改过，写下去可能盖掉它。
   * 但要记得没做完（`pullIncomplete`）：游标一前进，之后就再也看不到这次变化了。
   */
  const plannedPaths = [...plannedPullPlan.download, ...plannedPullPlan.conflicts].map((item) => item.path);
  if ([...plannedPaths, ...plannedPullPlan.removeLocal].some((path) => unreadableFiles.has(path))) pullIncomplete = true;
  const pullPlan = {
    ...plannedPullPlan,
    download: plannedPullPlan.download.filter((item) => !caseFoldPaths.has(item.path) && !unreadableFiles.has(item.path)),
    removeLocal: plannedPullPlan.removeLocal.filter((path) => !caseFoldPaths.has(path) && !unreadableFiles.has(path)),
    conflicts: plannedPullPlan.conflicts.filter((item) => !caseFoldPaths.has(item.path) && !unreadableFiles.has(item.path)),
    ...(plannedPullPlan.inSync === undefined
      ? {}
      : { inSync: plannedPullPlan.inSync.filter((item) => !caseFoldPaths.has(item.path)) }),
  };

  /**
   * 把一条冲突**记进账本**（N1：远端没变的那几轮也不能让它从列表里消失、更不能被推出去）。
   *
   * 账本里还没有这一条时（「两边各自新建了同一路径」，或推送时撞了 409 的新文件）要先补一条
   * **占位**：`remoteHash: null` + `localHash: null`。这样选是有意的 ——
   * - `remoteHash: null` ⇒ 下一轮 `planPull` 仍然判「远端变了」、`localHash: null` ⇒ 仍然判「本地变了」，
   *   于是它会被**重新判成冲突**，而不是被当成「远端没动」放行推送；
   * - **绝不能**把 `remoteHash` 记成远端当前值：那等于把 CAS 依据前移，下一轮用户一改本地，
   *   推送就会静默盖掉对方那一版（H1，红线 5）。
   * 用户裁决（`resolution.ts`）时这一条会被整体重写。
   */
  const recordPendingConflict = (path: string, kind: ConflictKind, localId: string | null, remoteId: string | null): void => {
    let entry = ledger.files[path];
    if (entry === undefined) {
      entry = {
        bid: ledger.bids[path] ?? allocateBid(ledger, path),
        localHash: null,
        remoteHash: null,
        rev: null,
        imported: true,
        syncedAt: now(),
      };
      ledger.files[path] = entry;
    }
    entry.pendingConflict = { kind, localId, remoteId, at: now() };
  };

  /**
   * 两边**只差格式**（换行符 / BOM / 末尾空行）⇒ 按「已经同步好了」记账，**不改写本地**。
   *
   * 以前的做法是「采用远端字节」：Windows 推上去的 CRLF 会把 Mac 上的 LF 文件整篇改写
   * （真机：309 篇笔记在 git 里全部变成「已修改」）。现在两边各留各的字节，只在账本里
   * 把本机标识与远端标识配成一对 —— 下一轮 `planPush` 看本地没变、`planPull` 看远端没变，
   * 自然不会再撞。哪边以后真改了内容，就按普通的单边修改传过去。
   */
  const settleFormattingOnly = (path: string, localHash: string, remote: ProviderReadResult): void => {
    const existing = ledger.files[path];
    ledger.files[path] = {
      bid: existing?.bid ?? ledger.bids[path] ?? allocateBid(ledger, path),
      localHash,
      remoteHash: remote.hash,
      rev: remote.rev,
      imported: true,
      syncedAt: now(),
    };
  };

  const conflicts: EngineConflict[] = [];
  const pushConflicts: EngineConflict[] = [];
  const appliedPaths: string[] = [...recasedPaths];
  const pushedPaths: string[] = [];
  const pulledPaths: string[] = [];
  const deletedPaths: string[] = [];
  const remoteDeletedPaths: string[] = [];
  /** 扫描之后本机又变了，这一条没有写盘 / 删盘：两边都留着，列为冲突。`remoteId === null` = 远端删了它。 */
  const recordChangedSinceScan = (path: string, remoteId: string | null, localId: string | null): void => {
    const kind: ConflictKind = remoteId === null
      ? "deleted-remotely-modified-locally"
      : localId === null ? "deleted-locally-modified-remotely" : "both-modified";
    conflicts.push({ path, kind, localId, remoteId });
    recordPendingConflict(path, kind, localId, remoteId);
    log("conflict", { path, reason: kind, changedSinceScan: true });
  };
  let pushed = 0;
  let pulled = 0;
  /** 远端墓碑（本地删了 → 推上去）。 */
  let remoteDeleted = 0;
  /** 远端删了 → 删本地。 */
  let deleted = 0;

  /*
   * ## 与 `diff.ts` 的职责交界（一处容易混的地方，写清楚）
   *
   * `planPush` 的 `modified` 包含「两边都改了」的那些路径（它只看「本地变了没」）。
   * 而「两边都改」的正确处置是**列出、不推**（§6.2）。所以先把 `planPull` 判出的冲突路径
   * 从推送清单里摘掉 —— 否则引擎会把用户还没裁决的本地版本**直接覆盖到远端**。
   */
  /*
   * ★ **仅格式不同 ⇒ 按「已同步」处理**（BOM / 换行符 / 末尾空行）。
   *
   * 两台设备各自保存时行尾可能不同（Windows 记事本写 CRLF、编辑器写 LF），
   * 于是同一篇会字节不同、被判成「两边都改了」。用户看到的是一条冲突，
   * 点开对比**完全一样** —— 判宽了会吞真改动，判窄了就永远是噪音。
   *
   * 处置方式不是「忽略」而是**在账本里收敛**（`settleFormattingOnly`）：两边各留各的字节，
   * 账本把这一对标识记成「已同步」。只忽略不记账的话，下一轮还会再撞一次；
   * 而「采用远端字节」会把另一台设备的换行风格强加给本机（见 `settleFormattingOnly`）。
   *
   * 代价是每条冲突多一次 `provider.read`；只在**有冲突**时才发生，可以接受。
   */
  const settledPaths = new Set<string>();
  /*
   * ★ 远端变了、但本地已经是同一份（`planPull` 的 `inSync`）⇒ 只把账本对齐，不下载、也不推。
   * 上一轮在记账之前失败（比如大文件超时）时，已经写下去的那些文件靠这一条免于整批重拉。
   */
  for (const item of pullPlan.inSync ?? []) {
    const local = localByPath.get(item.path);
    const remote = treeEntryByPath.get(item.path);
    if (local === undefined || remote === undefined) continue;
    const existing = ledger.files[item.path];
    ledger.files[item.path] = {
      bid: existing?.bid ?? ledger.bids[item.path] ?? allocateBid(ledger, item.path),
      localHash: local.hash,
      remoteHash: remote.hash,
      // 增量拼出来的树没有 rev（空串）：那就沿用账本里原来的。
      rev: remote.rev !== "" ? remote.rev : existing?.rev ?? null,
      imported: true,
      syncedAt: now(),
    };
    settledPaths.add(item.path);
  }
  const effectiveConflicts = await filterFormattingOnly(pullPlan.conflicts, {
    provider,
    deps,
    onFormattingOnly: (path, remote) => {
      const local = localByPath.get(path);
      if (local === undefined) return;
      settleFormattingOnly(path, local.hash, remote);
      settledPaths.add(path);
    },
    log,
  });

  const conflictedPaths = new Set([...effectiveConflicts.map((item) => item.path), ...caseFoldPaths]);
  // 刚在账本里收敛掉的路径这一轮也不推：本地那份与远端只差格式，推上去只会把对方的字节换掉。
  const pushAdded = pushPlan.added.filter(
    (file) => !(scanIncomplete && localRenames.has(file.path)) && !conflictedPaths.has(file.path) && !settledPaths.has(file.path) && !ignored(file.path) && !blockedPaths.has(file.path),
  );
  const pushModified = pushPlan.modified.filter(
    (file) => !conflictedPaths.has(file.path) && !settledPaths.has(file.path) && !ignored(file.path) && !blockedPaths.has(file.path),
  );
  /*
   * ★ **冲突路径不推删除**：`planPull` 已经判出「本地删了、远端改过」时，
   * 再去 `delete` 只会拿一个过期的 CAS 依据撞 409 —— 而且每轮都撞一次。
   * 直接交给冲突清单，等用户裁决（§6.1 L2）。
   *
   * 忽略路径同理：它们在同步里双向不存在（红线 8），既不推删除也不进 diff。
   */
  const renamedAway = new Set(scanIncomplete ? [] : localRenames.values()); // 旧名由推送新名那一步删，不占删除保护的额度
  const pushDeleted = pushPlan.deleted.filter(
    (path) => !renamedAway.has(path) && !conflictedPaths.has(path) && !ignored(path) && !blockedPaths.has(path),
  );

  /*
   * ★★ **推送侧的删除闸门**（H3）。
   *
   * 拉取侧一直有 `applyTruncationGuard` + `assertDeletionBudget` 两道闸门，而推送侧
   * （「本地扫描里没有 ⇒ 推墓碑」）**一道都没有** —— 恰恰是最容易把一次误判放大成
   * 「所有设备一起删文件」的那条路。这里补上同样的两道：
   *
   * 1. 本地扫描没扫全（有目录读不到）⇒ 一条都不删（挂起，等下一轮扫全再说）；
   * 2. 一次要删的条数超过阈值 ⇒ 整批不删，记进账本请用户确认（`deletionGuard.ts`）。
   */
  const totalKnown = Object.values(ledger.files).filter((file) => file.imported).length;
  let blockedDeletes = 0;
  let deletionGuardMessage: string | null = null;
  const suspendedPushDeletes: string[] = [];
  const heldDeletes = { push: [] as string[], pull: [] as string[] };
  /** 这一轮从远端新来的路径（账本里原本没有）：拉取侧认「改名」要用。 */
  const freshFromRemote = new Set(pullPlan.download.map((item) => item.path).filter((path) => ledger.files[path] === undefined));
  let pushDeletesToRun = pushDeleted;
  if (pushDeleted.length > 0) {
    if (scanIncomplete) {
      suspendedPushDeletes.push(...pushDeleted);
      pushDeletesToRun = [];
      log("guard", { suspendedPushDeletes: pushDeleted.length, scanIncomplete: true });
    } else {
      const verdict = guardDeletions({
        side: "push",
        paths: pushDeleted,
        ledger,
        local: localFiles,
        fresh: new Set(pushAdded.map((file) => file.path)),
        confirmed: confirmedDeletes,
        totalKnown,
      });
      pushDeletesToRun = verdict.run;
      heldDeletes.push = verdict.held;
      blockedDeletes += verdict.held.length;
      deletionGuardMessage = verdict.message;
      if (verdict.held.length > 0) log("guard", { blockedDeletes, totalKnown, side: "push" });
    }
  }

  /*
   * 进度条：规划完成后总数即确定（推 + 拉 + 两类删除）。
   * 冲突路径**不计入**（它们不会被引擎动）。
   */
  const onProgress = input.onProgress;
  let progressDone = 0;
  /**
   * 一个计划项**处理完了**（不管结果是通过、冲突、还是"跳过"）。
   *
   * ★ 进度条的数必须能走到 100%（L3）：以前只有"真的写成功了"才 tick，而冲突 / 伪冲突 /
   * vanished / 被挂起 / 被预算拦下的条目虽然计入了 total，却永远不推进 ——
   * 于是 `done < total` 恒成立，界面停在 87/100 然后整条消失。
   */
  const finishOne = (count = 1): void => {
    progressDone += count;
    tick();
  };
  const progressTotal =
    pushAdded.length +
    pushModified.length +
    pushDeletesToRun.length +
    pullPlan.download.length +
    pullPlan.removeLocal.length;
  const tick = (): void => onProgress?.({ done: progressDone, total: progressTotal });
  tick();

  // 碰撞组的每一条都单独进清单：用户能同时看到两个需要处理的名字。
  for (const path of [...caseFoldPaths].sort()) {
    const local = localByPath.get(path);
    const remote = treeEntryByPath.get(path);
    const entry: EngineConflict = {
      path,
      kind: "case-fold-collision",
      localId: local?.hash ?? null,
      // 没列树的那一轮不知道远端有什么，写成 null 会被下一轮当成「远端没有」。
      remoteId: remote?.hash ?? (remoteUnchanged ? remoteIdFromLedger(ledger.files[path]) : null),
    };
    conflicts.push(entry);
    recordPendingConflict(path, entry.kind, entry.localId, entry.remoteId);
    log("conflict", { path, reason: entry.kind });
  }

  for (const item of effectiveConflicts) {
    const local = localByPath.get(item.path);
    const remote = treeEntryByPath.get(item.path);
    conflicts.push({
      path: item.path,
      kind: item.reason,
      localId: local?.hash ?? null,
      remoteId: remote?.hash ?? null,
    });
    // ★ 记进账本：下一轮即使「远端没变、不跑 planPull」，这条冲突也不会从列表里消失（N1）。
    recordPendingConflict(item.path, item.reason, local?.hash ?? null, remote?.hash ?? null);
    log("conflict", { path: item.path, reason: item.reason });
  }

  /*
   * 账本里**仍然挂着**的冲突也要报出来（本轮没有被 diff 重新判出来的那些）。
   * 去重按路径：同一路径本轮已经报过就不再追加。
   */
  const reportedConflicts = new Set(conflicts.map((item) => item.path));
  for (const path of blockedPaths) {
    if (reportedConflicts.has(path)) continue;
    const pending = ledger.files[path]?.pendingConflict;
    if (pending === undefined) continue;
    conflicts.push({
      path,
      kind: pending.kind,
      localId: localByPath.get(path)?.hash ?? pending.localId,
      remoteId: treeEntryByPath.get(path)?.hash ?? pending.remoteId,
    });
    log("conflict", { path, reason: pending.kind, pending: true });
  }

  /* ------------------------------------------------------------------ 推送 */

  /*
   * ★ P1：**有界并发**推送。旧实现是 `for … await` —— 一次只有一个请求在飞，
   * 吞吐被单次往返（实测 p50 ≈ 190ms）钉死在 ~5 篇/秒。并发 8 实测 ~28 请求/秒。
   * 上限刻意压得比较低：服务端按账号限流，堆太多请求只会换来一片 429。
   */
  const concurrency = Math.max(1, Math.floor(input.concurrency ?? DEFAULT_SYNC_CONCURRENCY));
  const rejectedPushes: RejectedPush[] = [];
  /** 在远端删一条（留墓碑）。最后一次推送其实成功了、只是没等到响应时，以它为基准再删一次。 */
  const removeRemote = async (path: string): ReturnType<SyncProvider["delete"]> => {
    const did = deps.didOf(path);
    const remove = (): ReturnType<SyncProvider["delete"]> =>
      provider.delete({ did, baseHash: ledger.files[path]?.remoteHash ?? null });
    const result = await remove();
    const unconfirmed = "conflict" in result ? result.conflict.current : null;
    if (unconfirmed === null || !isOwnPendingPush(ledger, path, unconfirmed.hash)) return result;
    confirmPendingPush(ledger, path, unconfirmed, { now: now(), allocateBid: (item) => allocateBid(ledger, item) });
    return remove();
  };
  /**
   * 本机改了大小写的那一条：推新名之前先删远端旧名。
   *
   * 远端旧名在列树之后又被别人改过 ⇒ 返回 false：两个名字都留着、列为碰撞，新名也不推。
   */
  const removeRenamedRemote = async (from: string, file: EngineLocalFile): Promise<boolean> => {
    const result = await removeRemote(from);
    if ("conflict" in result) {
      const remoteId = result.conflict.current?.hash ?? null;
      recordPendingConflict(from, "case-fold-collision", null, remoteId);
      recordPendingConflict(file.path, "case-fold-collision", file.hash, null);
      pushConflicts.push(
        { path: from, kind: "case-fold-collision", localId: null, remoteId },
        { path: file.path, kind: "case-fold-collision", localId: file.hash, remoteId: null },
      );
      log("delete", { path: from, renamedTo: file.path, conflict: true });
      return false;
    }
    delete ledger.files[from];
    clearPendingPush(ledger, from);
    remoteDeleted += 1;
    remoteDeletedPaths.push(from);
    log("delete", { path: from, renamedTo: file.path, remote: true });
    return true;
  };
  const pushItems: EngineLocalFile[] = [];
  for (const file of [...pushAdded, ...pushModified]) {
    const skip = input.skipPush?.(file.path, file.hash) ?? null;
    if (skip !== null) {
      if (skip.reason === "refused") failures.push({ path: file.path, stage: "push", message: skip.message, retryable: false, hash: file.hash });
      else rejectedPushes.push({ path: file.path, hash: file.hash, reason: skip.reason, message: skip.message });
      finishOne();
      continue;
    }
    notePendingPush(ledger, file.path, file.hash);
    pushItems.push(file);
  }
  // ★ 先落盘、再发请求：响应丢了 / 中途关窗时，下一次要靠它认出「远端那版就是自己推的」。
  if (pushItems.length > 0) await persistLedger();
  /** 读出要发的那一份；读不出来记到它自己头上，返回 `null`。 */
  const readPush = async (file: EngineLocalFile): Promise<ProviderPutInput | null> => {
    try {
      const bytes = await deps.readLocal(file.path);
      // CAS 依据 = 上次同步时**远端**那一版；`null` 表示本地认为远端还没有这一条。
      return { did: deps.didOf(file.path), bytes, hash: file.hash, baseHash: ledger.files[file.path]?.remoteHash ?? null };
    } catch (error) {
      forgetPendingPush(ledger, file.path, file.hash);
      failItem(file.path, "push", error, file.hash);
      return null;
    }
  };
  const pushOne = async (file: EngineLocalFile): Promise<void> => {
    // 先读出内容再动远端：读不出来时，旧名不能先被删掉。
    const put = await readPush(file);
    if (put === null) return;
    const renamedFrom = localRenames.get(file.path);
    if (renamedFrom !== undefined) {
      let removed: boolean;
      try {
        removed = await removeRenamedRemote(renamedFrom, file);
      } catch (error) {
        if (isItemError(error)) forgetPendingPush(ledger, file.path, file.hash);
        failItem(file.path, "push", error, file.hash);
        return;
      }
      if (!removed) {
        forgetPendingPush(ledger, file.path, file.hash); // 新名没有发出去
        finishOne();
        return;
      }
    }
    // 删旧名会改账本，CAS 依据以删完之后的为准。
    await settlePush(file, { ...put, baseHash: ledger.files[file.path]?.remoteHash ?? null });
  };
  /** 处理一条的答复。`answered` = 批量里已经拿到的结果；没给就现在单独发。 */
  const settlePush = async (file: EngineLocalFile, put: ProviderPutInput, answered?: ProviderPutOutcome): Promise<void> => {
    let result: Awaited<ReturnType<SyncProvider["put"]>>;
    try {
      if (answered !== undefined && "error" in answered) throw answered.error;
      result = answered ?? (await provider.put(put));
      const current = "conflict" in result ? result.conflict.current : null;
      if (current !== null && current.hash !== file.hash && isOwnPendingPush(ledger, file.path, current.hash)) {
        // 409 撞上的是**自己**上一次推的（那次没等到响应）：以它为基准再推一次。
        confirmPendingPush(ledger, file.path, current, { now: now(), allocateBid: (path) => allocateBid(ledger, path) });
        notePendingPush(ledger, file.path, file.hash);
        await persistLedger();
        log("push", { path: file.path, confirmedLate: 1 });
        result = await provider.put({ ...put, baseHash: current.hash });
      }
    } catch (error) {
      /*
       * ★ 413（空间满了 / 单个文件太大）只是**这一条**上不去：记下来、接着推别的。
       * 以前它会让整轮失败 —— `runBounded` 停止领取新条目，于是排在它后面的文件
       * 也永远推不上去，而状态栏只显示「同步出错了」。
       */
      if (error instanceof SyncProviderError && error.status === 413) {
        forgetPendingPush(ledger, file.path, file.hash);
        rejectedPushes.push({
          path: file.path,
          hash: file.hash,
          reason: error.serverCode === "too-large" ? "too-large" : "quota",
          message: error.message,
        });
        log("push", { path: file.path, rejected: error.serverCode ?? "413" });
        finishOne();
        return;
      }
      // 服务端明确不收这一条（名字不合法、只读成员）：没有写进去，不算「没确认」。
      if (isItemError(error)) forgetPendingPush(ledger, file.path, file.hash);
      failItem(file.path, "push", error, file.hash);
      return;
    }
    // 走到这里就有了明确的答复（成功或冲突），不再是「没确认」。
    clearPendingPush(ledger, file.path);
    if ("conflict" in result) {
      /*
       * 远端在我们列树之后前进了。**不重试、不强推**（§6.1 L2：两份都留着，让用户裁决）。
       *
       * ★★ **绝不把 CAS 依据前移到远端当前值**（这正是 H1 的成因）。
       * 一旦前移：下一轮 `planPush` 判「本地改了」、`If-Match` 又恰好命中远端当前版本
       * ⇒ 本地那一版**静默覆盖**掉对方的修改，用户根本来不及裁决（红线 5）。
       * 保持旧依据 ⇒ 下一轮仍然是 409 ⇒ 冲突每轮都如实列出（幂等、不多写一个字节），
       * `planPull` 也会把「两边都改了」判进冲突清单。**一个多余的请求 << 一次静默覆盖。**
       */
      const remoteEntry = result.conflict.current;
      /*
       * ★ **false conflict（伪冲突）**：两边都改了，但**改成了同一份内容**。
       *
       * 这在一台设备上改、另一台把它原样抄了一遍，或者两台设备同时把同一个开关
       * 拨到同一边时**真的会发生**。站在用户角度这就是「已经同步好了」，
       * 报一个冲突然后等他去裁决，只会让他白点一次「保留本地」。
       *
       * 拉取那一侧早就有这条判定（`diff.ts` 的 `planPull`），推这一侧一直没有 ——
       * 于是「同内容」在推的时候仍然会进冲突账本。这里补上。
       */
      if (remoteEntry !== null && remoteEntry.hash === file.hash) {
        ledger.files[file.path] = {
          bid: ledger.bids[file.path] ?? allocateBid(ledger, file.path),
          localHash: file.hash,
          remoteHash: remoteEntry.hash,
          rev: remoteEntry.rev,
          imported: true,
          syncedAt: now(),
        };
        log("push", { path: file.path, redundant: true });
        finishOne();
        return;
      }
      /*
       * ★ 推送这一侧也要认「只差格式」（拉取侧早就有 `filterFormattingOnly`）。
       *
       * 少了它，「两台设备各有一份、只差 CRLF/LF」的文件在推送时永远是冲突：
       * 远端标识与本地标识逐字不等 ⇒ 进冲突列表 ⇒ 用户点开一看「差 0 行」。
       */
      if (remoteEntry !== null) {
        const remote = await readIfFormattingOnly(provider, deps, file.path);
        if (remote !== null) {
          settleFormattingOnly(file.path, file.hash, remote);
          log("push", { path: file.path, formattingOnly: true });
          finishOne();
          return;
        }
      }
      // ★ 账本的 CAS 依据（`localHash` / `remoteHash` / `rev`）**一个字都不改** ——
      //   远端当前值只用于把冲突描述清楚（`remoteId`）。但冲突本身要**记下来**（N1），
      //   否则下一轮「远端没变」时它会从界面上消失，而且每一轮都会重推、重撞一次 409。
      recordPendingConflict(file.path, "both-modified", file.hash, remoteEntry?.hash ?? null);
      pushConflicts.push({
        path: file.path,
        kind: "both-modified",
        localId: file.hash,
        remoteId: remoteEntry?.hash ?? null,
      });
      log("push", { path: file.path, conflict: true });
      finishOne();
      return;
    }
    const bid = ledger.bids[file.path] ?? allocateBid(ledger, file.path);
    ledger.files[file.path] = {
      bid,
      localHash: file.hash,
      remoteHash: result.hash,
      rev: result.rev,
      imported: true,
      syncedAt: now(),
    };
    pushed += 1;
    pushedPaths.push(file.path);
    finishOne();
    log("push", { path: file.path, bytes: file.bytes });
  };
  /** 发一批；整批被拒（太大 / 形状不对）就对半拆，拆到单条走 `put` 拿到它自己的原因。 */
  const pushChunk = async (files: EngineLocalFile[]): Promise<void> => {
    const batch: { file: EngineLocalFile; put: ProviderPutInput }[] = [];
    for (const file of files) {
      const put = await readPush(file);
      if (put !== null) batch.push({ file, put });
    }
    if (batch.length === 0) return;
    let outcomes: ProviderPutOutcome[];
    try {
      outcomes = await provider.putMany!(batch.map((item) => item.put));
    } catch (error) {
      if (!(error instanceof SyncProviderError)) throw error;
      if (error.status === 413 || error.status === 400) {
        if (batch.length === 1) return settlePush(batch[0]!.file, batch[0]!.put);
        log("push", { batchSplit: batch.length });
        const middle = Math.ceil(batch.length / 2);
        await pushChunk(batch.slice(0, middle).map((item) => item.file));
        return pushChunk(batch.slice(middle).map((item) => item.file));
      }
      // 只读成员：整批都是同一个答复，不用再逐条去问。
      if (!isItemError(error)) throw error;
      outcomes = batch.map(() => ({ error }));
    }
    // 某一条撞上影响全局的错误（例如 5xx）时，先把同一批里已经写成的记完账，再抛。
    let fatal: { error: unknown } | null = null;
    for (const [index, { file, put }] of batch.entries()) {
      try {
        await settlePush(file, put, outcomes[index]!);
      } catch (error) {
        fatal ??= { error };
      }
    }
    if (fatal !== null) throw fatal.error;
  };
  if (typeof provider.putMany === "function" && pushItems.length > PUSH_BATCH_MIN) {
    // 只改了大小写的改名要先删旧名再推新名，不进批量。
    const { chunks, singles } = splitBatches(pushItems.filter((file) => !localRenames.has(file.path)), (file) => file.bytes);
    // 先小后大，大文件同时只传两个：与下载同一个理由。
    await runBounded(chunks, concurrency, pushChunk);
    await runBounded(pushItems.filter((file) => localRenames.has(file.path)), concurrency, pushOne);
    await runBounded(singles, Math.min(2, concurrency), pushOne);
  } else {
    await runBounded(pushItems, concurrency, pushOne);
  }

  /* --------------------------------------- 推送删除（本地删了 → 远端墓碑） */

  /*
   * ⚠️ 这一轮原先**漏了**（测试当场抓到：A 删掉文件推上去之后，B 端什么都不知道）。
   *
   * `planPush().deleted` 的判据是「**账本里有**（`imported: true`，即我们物化过它）、
   * **本地扫描里没有**」—— 所以它只可能是「用户删了我们管着的这一条」，不可能是
   * 「没导入过的远端条目」（那些 `imported: false`，被 `planPush` 明确跳过）。
   * 把它转成远端墓碑既安全又**必须**：不发这个墓碑，另一端永远不会知道文件被删了
   * —— §6.4 规则 3 说的正是「丢掉一个 delete 会让文件复活」。
   *
   * 走 `provider.delete()`（**逻辑**删除、留墓碑），不是物理删。CAS 用账本里的
   * `remoteHash`：远端在我们列树之后被别人改过 → 返回冲突 → 不删，交用户裁决。
   */
  await runBounded(pushDeletesToRun, concurrency, async (path) => {
    let result: Awaited<ReturnType<SyncProvider["delete"]>>;
    try {
      result = await removeRemote(path);
    } catch (error) {
      failItem(path, "delete-remote", error);
      return;
    }
    if ("conflict" in result) {
      /*
       * 本地删了、远端又改了 ⇒ **不删、不重试**，交给用户裁决。
       * 同样**不改写**账本的 CAS 依据（理由见上面 put 那条注释）。
       *
       * kind 必须是 `deleted-locally-modified-remotely`（本地删 / 远端改）——
       * 之前写成 `deleted-remotely-modified-locally`（远端删 / 本地改）是反的，
       * 界面上会把冲突方向说反（L1）。
       */
      const current = result.conflict.current;
      const conflictedEntry = ledger.files[path];
      if (conflictedEntry !== undefined) {
        conflictedEntry.pendingConflict = {
          kind: "deleted-locally-modified-remotely",
          localId: null,
          remoteId: current?.hash ?? null,
          at: now(),
        };
      }
      pushConflicts.push({
        path,
        kind: "deleted-locally-modified-remotely",
        localId: null,
        remoteId: current?.hash ?? null,
      });
      log("delete", { path, conflict: true });
      finishOne();
      return;
    }
    /*
     * 删成功（或远端早就没了：`gone`，服务端 410）⇒ **账本整条去掉**，与 `resolution.ts` 的
     * 「本地已删 · 保留本地」同一个处置。
     *
     * ⚠️ 以前这里「保留那一条、只把 `localHash` 置空」，想让本地记得「这条我们管过」。
     * 但 `imported: true` + 本地没有 ⇒ `planPush` **每一轮**都把它判成「本地删了」再发一次
     * DELETE，服务端回 410，引擎又把它原样记回去 —— 墓碑永久留在账本里，删过的笔记越多，
     * 每轮白发的请求越多（真机：同步明显变慢）。`hasPendingLocalChanges` 也因此永远为真。
     * 另一个后果：别的设备后来在同一路径新建了笔记，这里会误判成「本地删了 / 远端改了」的冲突，
     * 而正确的处置是直接拉下来（账本里没有这一条时 `planPull` 就是这么做的）。
     * 「删除」的痕迹由远端墓碑承担（§6.4 规则 3），本地不需要再记一份。
     */
    delete ledger.files[path];
    clearPendingPush(ledger, path);
    if (!("gone" in result)) {
      remoteDeleted += 1;
      remoteDeletedPaths.push(path);
    }
    finishOne();
    log("delete", { path, remote: true, ...("gone" in result ? { gone: true } : {}) });
  });

  /* ------------------------------------------------------------------ 拉取 */

  /*
   * ★ P1：拉取同样改为**有界并发**（与推送同一个理由：每篇一个请求，串行被往返钉死）。
   *
   * `deps.writeLocal` 与账本更新都在各 worker 内完成；账本写入是**同步**的，
   * 所以不会有两个 worker 交错改同一条。
   */
  /** 把一条拉取结果落到本地并记账（单条与批量两条路径共用这一份）。 */
  const applyPulled = async (item: { path: string; sha: string }, read: ProviderReadResult | null): Promise<void> => {
    try {
      await writePulled(item, read);
    } catch (error) {
      failItem(item.path, "pull", error);
    }
  };
  /** 单独取一条并落地；取不到（只关它自己的错）同样记进清单。 */
  const pullOne = async (item: { path: string; sha: string }): Promise<void> => {
    let read: ProviderReadResult | null;
    try {
      read = await provider.read(deps.didOf(item.path));
    } catch (error) {
      failItem(item.path, "pull", error);
      return;
    }
    await applyPulled(item, read);
  };
  const writePulled = async (item: { path: string; sha: string }, read: ProviderReadResult | null): Promise<void> => {
    if (read === null) {
      /*
       * 列树时还在、读的时候没了（另一端刚删）→ 不算错：留给**下一次同步**按
       * 「远端删除」处理。这里**不猜**（§6.1）。
       */
      log("pull", { path: item.path, vanished: true });
      finishOne();
      return;
    }
    const written = await deps.writeLocal(item.path, read.bytes, localByPath.get(item.path)?.hash ?? null);
    if (!written.applied) {
      recordChangedSinceScan(item.path, item.sha, written.currentHash);
      finishOne();
      return;
    }
    const bid = ledger.bids[item.path] ?? allocateBid(ledger, item.path);
    ledger.files[item.path] = {
      bid,
      localHash: written.hash,
      remoteHash: item.sha,
      rev: read.rev,
      imported: true,
      syncedAt: now(),
    };
    if (!localByPath.has(item.path) && spellOnDisk(item.path) !== item.path) {
      (ledger.diskPaths ??= {})[item.path] = spellOnDisk(item.path);
    }
    appliedPaths.push(item.path);
    pulledPaths.push(item.path);
    pulled += 1;
    finishOne();
    log("pull", { path: item.path, bytes: read.bytes.byteLength });
  };

  /*
   * ★ **批量取**：provider 支持 `readMany` 时，把 50 条合成一个请求。
   *
   * 为什么值得：请求数 = 文件数时，吞吐被**往返延迟**钉死（实测 555 篇要 555 次往返）。
   * 批量之后 555 篇 = 12 个请求 —— 首次全量从十几秒降到几秒量级，
   * 而且限流压力也小了一个数量级。
   *
   * 为什么要有退路：老服务端没有这个端点（404）、或整批/单条超限（413）。
   * 404 时**逐条退回**；413 时先**对半拆批**（服务端上限比正常一批大得多，
   * 拆几次就回到上限内），拆到单条仍超限才走 `read()` 拿到准确的错误。
   * 绝不让整轮同步因为批量失败 —— 批量只是优化。
   */
  if (deps.alignLocalFolderCase !== undefined) {
    const fresh = pullPlan.download.filter((item) => !localByPath.has(item.path)).map((item) => item.path);
    for (const dir of foldersToAlign(fresh, new Set([...localByPath.keys(), ...unreadableFiles]))) {
      try {
        await deps.alignLocalFolderCase(dir);
      } catch (error) {
        // 目录没改成：里面的先不写，写进去会落在旧写法的目录里、被当成本机改了名。
        for (const item of pullPlan.download.filter((entry) => entry.path.startsWith(`${dir}/`))) failItem(item.path, "pull", error);
        pullPlan.download = pullPlan.download.filter((entry) => !entry.path.startsWith(`${dir}/`));
      }
    }
  }
  if (typeof provider.readMany === "function" && pullPlan.download.length > 1) {
    /*
     * ★ 分批按**字节**，不只按条数；大文件单独取。
     *
     * 以前一批固定 50 条：碰上一篇 1.4 MB 的笔记（或几 MB 的附件），整批响应被 base64
     * 撑到好几 MB，慢一点的线路（实测经 Cloudflare 约 80 KB/s）30 秒内传不完 ⇒ 整批超时 ⇒
     * 整轮失败重来，2~3 分钟停在「正在同步」。现在：
     * - 已知大小超过 `PULL_SINGLE_BYTES` 的走 `read()`（二进制直传，不经 base64，也不拖累别人）；
     * - 其余按「≤ PULL_BATCH_SIZE 条且 ≤ PULL_BATCH_BYTES 字节」装批。
     * 不知道大小的（增量拼出来的树不带 size）按小文件算 —— 增量多半是刚改的几篇，
     * 真碰上大的，传输层的「无进展才超时」也能让它传完。
     */
    const sizeOf = (path: string): number => treeEntryByPath.get(path)?.size ?? 0;
    const { chunks, singles } = splitBatches(pullPlan.download, (item) => sizeOf(item.path));
    if (singles.length > 0) log("pull", { large: singles.length });
    // 先小后大：几百篇小笔记先落地，界面上先「有东西」，大文件慢慢来。
    type PullItem = (typeof pullPlan.download)[number];

    /** 取一批并落地；404 逐条退回，413 / 400 对半拆批，其余错误如实抛（见下）。 */
    const pullChunk = async (items: PullItem[]): Promise<void> => {
      const dids = items.map((item) => deps.didOf(item.path));
      let results: Map<string, ProviderReadResult>;
      try {
        results = await provider.readMany!(dids);
      } catch (error) {
        /*
         * ★ **429 / 网络错误不能退化成逐条读**。
         *
         * 批量只是优化，退路原来是「老服务端没这个端点（404）或单条超限（413）」。
         * 但 429 也被吞进这条路时，一次「等 30 秒就好」会被放大成 **50 个请求**，
         * 每一个又各自撞 429 —— 限流从「等一下」变成「打死」。
         *
         * 所以只有「这个端点不可用」才退；其余（限流、5xx、网络）如实抛，
         * 交给调度器按退避重试整轮。
         */
        const status = error instanceof SyncProviderError ? error.status : null;
        if (status === 404) {
          log("pull", { batchFailed: true, reason: error instanceof Error ? error.message : String(error) });
          for (const item of items) await pullOne(item);
          return;
        }
        if (status === 413 || status === 400) {
          /*
           * 413 有两种：整批超过 `FILES_BATCH_MAX_BYTES`，或单条超过 `maxFileBytes`。
           * 对半拆对两者都成立：整批超限几次拆分就回到上限内；单条超限拆到 1 条时，
           * `read()` 会给出与服务端一致的那条错误，记到它自己头上。400（某一条的标识不合法）同理。
           */
          if (items.length === 1) {
            log("pull", { batchFailed: true, reason: status === 413 ? "single item too large" : "single item rejected" });
            await pullOne(items[0]!);
            return;
          }
          log("pull", { batchSplit: items.length });
          const middle = Math.ceil(items.length / 2);
          await pullChunk(items.slice(0, middle));
          await pullChunk(items.slice(middle));
          return;
        }
        throw error;
      }
      for (const [index, item] of items.entries()) await applyPulled(item, results.get(dids[index]!) ?? null);
    };
    await runBounded(chunks, concurrency, pullChunk);
    // 大文件同时只取两个：它们拼的是带宽，不是往返，并发开大只会让每一个都更慢。
    await runBounded(singles, Math.min(2, concurrency), pullOne);
  } else {
    await runBounded(pullPlan.download, concurrency, pullOne);
  }

  // 跟着改了名、内容不用再下载的那几条：对用户来说同样是「收到了一次改名」。
  for (const { from, to } of followed) {
    deletedPaths.push(from);
    deleted += 1;
    if (pulledPaths.includes(to)) continue;
    pulledPaths.push(to);
    pulled += 1;
  }

  /* -------------------------------------------------------------- 删除（拉取侧） */

  const guarded = applyTruncationGuard(pullPlan, tree.truncated);
  let pullDeletesToRun: string[] = [];

  if (guarded.removeLocal.length > 0) {
    const verdict = guardDeletions({
      side: "pull",
      paths: guarded.removeLocal,
      ledger,
      local: localFiles,
      fresh: freshFromRemote,
      confirmed: confirmedDeletes,
      totalKnown,
    });
    heldDeletes.pull = verdict.held;
    pullDeletesToRun = verdict.run;
    if (verdict.held.length > 0) {
      blockedDeletes += verdict.held.length;
      deletionGuardMessage = verdict.message;
      // 整批不删也要把进度推过去，否则 `done < total` 恒成立（L3）。
      finishOne(verdict.held.length);
      log("guard", { blockedDeletes, totalKnown });
    }
    for (const path of pullDeletesToRun) {
      /*
       * 删除候选与下载**同一个范围**（`planPull` 的 `pullable`，引擎传的是「同步范围内的一切」）。
       *
       * 以前这里另有一道 `isMaterializable`（更早是 `isMarkdownPath`）：两处判据不一致时，
       * 候选进得来、却永远删不掉，账本条目也不清，每轮重算一次（L5）。现在判据只在 `planPull` 里。
       */
      try {
        const removed = await deps.removeLocal(path, localByPath.get(path)?.hash ?? null);
        if (!removed.applied) {
          recordChangedSinceScan(path, null, removed.currentHash);
          finishOne();
          continue;
        }
        const existing = ledger.files[path];
        if (existing) delete ledger.files[path];
        appliedPaths.push(path);
        deletedPaths.push(path);
        deleted += 1;
        finishOne();
        log("delete", { path });
      } catch (error) {
        failItem(path, "delete-local", error);
      }
    }
  }

  // 被 `truncated` 挂起的删除也在计划里：它们不会被引擎动，但要计入"已处理"（L3）。
  if (guarded.suspendedDeletes.length > 0) finishOne(guarded.suspendedDeletes.length);

  settlePendingDeletions(ledger, {
    held: heldDeletes,
    unfinished: { push: pushDeletesToRun.filter((path) => confirmedDeletes.has(path)), pull: pullDeletesToRun },
    // 本机删了、要从云端拿回来而没拿成的：基线已经去掉，不记着的话增量里再也看不到它。
    restoreAgain: restoring.filter((path) => failures.some((item) => item.path === path && (item.stage === "pull" || item.stage === "read"))),
    unknown: (path) => viewIncomplete || unreadableFiles.has(path),
  });

  /* ---------------------------------------------------------------- 检查点 */

  /*
   * 检查点只用本轮**开始时**的游标：增量轮是 `changes` 回来的那个，全树轮是第一页列树的那个。
   *
   * 不能在推拉做完之后重新取「此刻」的游标：这一轮进行中别的设备推的改动，序号落在
   * 「开始」和「此刻」之间，而本轮的树里没有它们 —— 拿「此刻」当下一轮的 `since`，
   * 它们就永远收不到了，界面还显示「已同步」。
   *
   * 代价是自己推上去的那几条下一轮会再看见一次；它们的标识与账本相同，不会引起任何动作。
   */
  // 有没完成的拉取或删除：游标停在原地，下一轮还能从同一批变更里看到它们。
  if (pullIncomplete) log("checkpoint", { held: true });
  const checkpoint = pullIncomplete ? null : input.cursorHint || tree.cursor || null;
  let checkpointError: unknown;
  if (checkpoint !== null) {
    try {
      await provider.checkpoint(checkpoint);
      log("checkpoint", { cursor: checkpoint });
    } catch (error) {
      // 不在这里抛：文件已经落盘、账本也改了，得先让调用方刷新界面、写下账本，再把这个错误报出来。
      checkpointError = error;
      log("checkpoint", { failed: true });
    }
  }

  return {
    pushed,
    remoteDeleted,
    pulled,
    pushConflicts,
    conflicts,
    deleted,
    suspendedDeletes: guarded.suspendedDeletes,
    treeTruncated: tree.truncated,
    blockedDeletes,
    deletionGuardMessage,
    scanIncomplete,
    suspendedPushDeletes,
    resynced: false,
    pushedPaths,
    pulledPaths,
    deletedPaths,
    remoteDeletedPaths,
    rejectedPushes,
    failures,
    ledger,
    appliedPaths: appliedPaths.map((path) => ledger.diskPaths?.[path] ?? path),
    unknownDids,
    checkpoint: checkpointError === undefined ? checkpoint : null,
    ...(checkpointError === undefined ? {} : { checkpointError }),
  };
}

/**
 * 本地有没有**还没推上去**的改动（只看本地扫描 + 账本，**不发任何请求**）。
 *
 * 给「连上后游标一致 ⇒ 跳过同步」那条路用：游标只说明**远端**没动，
 * 说明不了本机 —— 应用关着时用别的编辑器改过、上次退出时去抖还没触发、
 * 上一轮推送失败后就关了窗口……这些改动都只在磁盘上，跳过同步它们就永远停在本机。
 *
 * 判定与 `syncOnce` 的推送计划同源（`planPush` + 同一套忽略规则）；
 * 挂着未裁决冲突、或删除还没确认的路径不算 —— 同步也不会推它们，算进来只会白跑一轮。
 * 用户已经点了「确认 / 恢复」而还没执行的要算（点完就断网、关窗的那种）。
 */
export async function hasPendingLocalChanges(ledger: SyncLedger, deps: SyncEngineDeps): Promise<boolean> {
  const isIgnored = deps.isIgnored ?? (() => false);
  const { localFiles, unreadableFiles } = nameLocal(ledger, await scanLocal(deps));
  const baselineView: BaselineLike = {
    files: Object.fromEntries(Object.entries(ledger.files).filter(([path]) => !isIgnored(path))),
  };
  const plan = planPush(baselineView, localFiles);
  const pushable = (path: string): boolean => ledger.files[path]?.pendingConflict === undefined;
  const pending = ledger.pendingDeletions ?? [];
  const waiting = new Set(pending.filter((item) => item.side === "push" && item.decision === undefined).map((item) => item.path));
  return (
    pending.some((item) => item.decision !== undefined) ||
    plan.added.some((file) => pushable(file.path)) ||
    plan.modified.some((file) => pushable(file.path)) ||
    plan.deleted.some((path) => pushable(path) && !unreadableFiles.has(path) && !waiting.has(path))
  );
}

/** 分配一个新的 bid（`state.ts` 的分配逻辑在这里用一次，保持 `nextBid` 单调）。 */
function allocateBid(ledger: SyncLedger, path: string): number {
  const bid = ledger.nextBid;
  ledger.nextBid += 1;
  ledger.bids[path] = bid;
  return bid;
}

/**
 * 增量同步（`changes()` 驱动）：先看远端有没有变，再决定要不要列树。
 *
 * `changes()` 返回 `resync: true`（游标过期）时**退化成一次全树同步** —— 这正是
 * Joplin 的 `resyncRequired` 语义（§6.4 规则 2），也是这里唯一「降级」的地方。
 *
 * ⚠️ **不要把 `changes()` 当事件流**：它是**部分有序**的，官方明确顺序不保证并要求客户端
 * **幂等**（§4.7 设计点 5）。所以这里只拿它回答一个问题：「远端动过没有」。
 * 动了 → 走一次全树比对（`planPush`/`planPull` 本来就是全树比对，天然幂等）。
 */
export async function syncOnceIncremental(input: SyncOnceInput & { since?: string | null }): Promise<SyncOnceResult> {
  const { provider, deps } = input;
  const log = deps.log ?? (() => undefined);
  const since = input.since ?? null;

  /*
   * 没有游标（第一次同步 / 重装 / 缓存被清）⇒ 只能全树。
   * 这条路是**正确性优先**的：宁可多列一次树，也不能凭空的「我记得同步过」去跳过。
   */
  if (since === null) return syncOnce(input);
  // 有删除等着恢复：那些路径在远端没有「变更」，只有整树比对才看得到它们。
  if (needsFullTreeForRestore(input.ledger)) return syncOnce(input);

  let changes;
  try {
    changes = await provider.changes({ since });
  } catch (error) {
    /*
     * `changes` 挂了就退回全树 —— 它是**优化**，不该让同步失败。
     * 但「密钥被轮换 / 被禁用」是另一回事：那必须往上抛，让状态栏说准
     * （§1.5 代价 2 的指定文案）。所以只有这一类继续抛。
     */
    if (error instanceof SyncProviderError && (error.code === "signed-out" || error.code === "disabled" || error.code === "forbidden")) throw error;
    log("changes", { failed: true });
    return syncOnce(input);
  }
  log("changes", { count: changes.changes.length, resync: changes.resync === true });

  /** 这一轮后面的 partial 反查与 syncOnce 共用同一份本地清单。 */
  const scan = await scanLocal(deps);

  if (changes.resync === true) {
    // 游标过期（远端流水被裁剪）⇒ 退化成全树比对（§6.4 规则 2）。
    const result = await syncOnceWithScan(input, scan);
    return { ...result, resynced: true };
  }

  // 只动了元记录（对照表）⇒ 对文件来说等于「远端没变」（对照表由会话自己读，见 `pathMap.ts`）。
  const fileChanges = changes.changes.filter((change) => !isMetaDid(change.did));
  if (fileChanges.length === 0) {
    /*
     * ★ 远端一个变更都没有 ⇒ **不列树、不做拉取计划**，只把本地改动推上去。
     *
     * 这是「改一个字也要把 500 篇的树拉一遍」的终点：远端没动时，一次同步只剩
     * 「本地扫描（有哈希缓存，只读改了的那一个）+ 可能的推送」。
     *
     * 注意这里**不能**顺手跳过同步：本地改动仍然要推（否则「离线编辑 30 分钟 →
     * 恢复」这条场景里，本地改动会一直上不去）。
     */
    const result = await syncOnceWithScan({ ...input, remoteUnchanged: true, cursorHint: changes.cursor }, scan);
    return { ...result, resynced: false };
  }

  /*
   * ★ **变更驱动**：远端只动了几条时，不再整树比对。
   *
   * 把「变了的 did」翻成路径（明文模式下服务端直接带回来，E2EE 下靠本机反查表），
   * 再让 `buildPartialTree()` 用它拼出一棵与整树等价的树 —— `planPull()` 一行不改，
   * 而删除只可能来自远端**显式**的墓碑（§6.4 规则 7）。
   *
   * 任何一步拿不准（这一页没装完 / 认不出 did / 缺内容标识）都退回整树：
   * 方向永远是「宁可多拉一遍，不可漏拉一条」。
   */
  if (changes.truncated !== true) {
    const partial = await resolveChangedPaths(fileChanges, deps, scan.files.map((file) => file.path));
    if (partial !== null) {
      const result = await syncOnceWithScan({ ...input, partialRemote: partial, cursorHint: changes.cursor }, scan);
      return { ...result, resynced: false };
    }
    log("changes", { partialUnavailable: true });
  } else {
    log("changes", { truncated: true });
  }

  return syncOnceWithScan(input, scan);
}

/* ============================================================================
   分页与并发（P0/P1 修复的落点）
   ============================================================================ */

/** 一页列树最多取多少条。服务端 `clampLimit` 的上限是 2000。 */
export const TREE_PAGE_SIZE = 1000;

/**
 * 翻页上限（防御无限循环）。
 *
 * 1000 条/页 × 50 页 = 5 万条 —— 远超单个笔记本的合理规模（本项目护栏
 * `MAX_SYNC_ENTRIES` 是 2 万）。真的撞到这里说明服务端没有前进（`startKey`
 * 语义被改坏），此时**如实报 truncated**，让删除推断继续被挂起，而不是假装取全了。
 */
export const TREE_MAX_PAGES = 50;

/**
 * **把整棵远端树取完**（按 `startKey` 翻页直到 `truncated === false`）。
 *
 * 为什么必须在这里做、而不是在 provider 里做：provider 的注释写得很清楚
 * （`providers/opennote.ts` 模块头 ③）—— `truncated` 是「禁止推断删除」的信号，
 * provider 若偷偷循环取完就把这个信号抹掉了。**取完并如实上报最终结论**是调用方的职责。
 *
 * 去重按 `did`：服务端 `startkey` 是**闭区间**，下一页的第一条就是上一页的最后一条。
 */
export async function fetchWholeTree(
  provider: SyncProvider,
  pageSize: number | undefined,
): Promise<{ entries: ProviderTreeEntry[]; truncated: boolean; cursor: string | null }> {
  const limit = Math.min(Math.max(pageSize ?? TREE_PAGE_SIZE, 1), 2000);
  const byDid = new Map<string, ProviderTreeEntry>();
  let cursor: string | null = null;
  let startKey: string | undefined;

  for (let page = 0; page < TREE_MAX_PAGES; page += 1) {
    const tree = await provider.tree({ limit, ...(startKey === undefined ? {} : { startKey }) });
    // 只记第一页的游标：翻页期间别人改了前面已经列过的条目，用后面几页的游标会漏掉它们。
    if (page === 0) cursor = tree.cursor;
    for (const entry of tree.entries) byDid.set(entry.did, entry);

    if (!tree.truncated) return { entries: [...byDid.values()], truncated: false, cursor };

    /*
     * ★★ **翻页锚点优先用服务端给的 `nextStartKey`**（= 这一页**原始行**的最后一条）。
     *
     * 为什么不能只用 `tree.entries.at(-1)`：服务端按原始行分页，而客户端看到的条目
     * 已经过滤掉 `_design/` / `_local/` / `syncinfo` / 墓碑 / 坏条目。一旦**整页都被过滤掉**，
     * 可见条目为空 ⇒ 旧代码直接放弃翻页 ⇒ 删除永久挂起、后面的页永远拉不到（M2）。
     *
     * 老服务端没有这个字段 ⇒ 回退到旧行为（可见条目最后一条），不改变既有语义。
     */
    const advance = tree.nextStartKey ?? tree.entries.at(-1)?.did;
    // 没有锚点（老服务端 + 空页）：服务端状态可疑，如实报「没取全」，让删除继续被挂起。
    if (advance === undefined) return { entries: [...byDid.values()], truncated: true, cursor };
    // 没前进（startkey 语义被改坏）：同上，宁可挂起删除也不猜。
    if (startKey === advance) return { entries: [...byDid.values()], truncated: true, cursor };
    startKey = advance;
  }

  return { entries: [...byDid.values()], truncated: true, cursor };
}

/**
 * 默认并发度。
 *
 * 8 → **4**（2026-10-22）：并发 8 在 RTT≈190ms 时能打出 **28~43 请求/秒**，
 * 而服务端的账号桶是「每分钟」给的 —— 客户端自己就把桶打空了，然后整批 429、
 * 整批停在 `Retry-After` 上。真正的速率控制现在在 `http.ts` 的限速器里
 * （默认 12/秒），并发只需要**盖住往返延迟**：12 × 0.19s ≈ 2.3，取 4 有富余。
 */
export const DEFAULT_SYNC_CONCURRENCY = 4;

/**
 * 一次批量取多少条正文（见 `/v1/files`）。
 *
 * 50 是折中：再大就会让单条响应被 base64 撑到几 MB（大附件场景），
 * 而再小就回到了「请求数接近文件数」。
 */
export const PULL_BATCH_SIZE = 50;

/** 一批正文的原始字节上限（base64 之后约 ×1.33）。慢线路上一批要能在几秒内传完。 */
export const PULL_BATCH_BYTES = 512 * 1024;

/** 超过这个大小的单条不进批量，走 `read()` 单独取（二进制直传，不经 base64）。 */
export const PULL_SINGLE_BYTES = 256 * 1024;

/**
 * 要推的不超过这个数，就照旧一篇一个请求：并发本来就能一起发完，批量省不出时间。
 * 等于默认并发数。
 */
export const PUSH_BATCH_MIN = 4;

/** 分批：大文件单独走；其余按「≤ PULL_BATCH_SIZE 条且 ≤ PULL_BATCH_BYTES 字节」装批。上传下载共用。 */
function splitBatches<T>(items: readonly T[], sizeOf: (item: T) => number): { chunks: T[][]; singles: T[] } {
  const singles: T[] = [];
  const chunks: T[][] = [];
  let current: T[] = [];
  let currentBytes = 0;
  for (const item of items) {
    const size = sizeOf(item);
    if (size > PULL_SINGLE_BYTES) {
      singles.push(item);
      continue;
    }
    if (current.length > 0 && (current.length >= PULL_BATCH_SIZE || currentBytes + size > PULL_BATCH_BYTES)) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return { chunks, singles };
}

/**
 * 变更超过这个条数，就不走「变更驱动」而直接列整树。
 *
 * 理由很实在：逐条比对要 1 次 `changes` + N 条下载，而整树是 1~2 个分页请求；
 * 变更很多时**整树反而更便宜**，而且没有「拼树」这一层推理。
 */
export const PARTIAL_CHANGE_LIMIT = 200;
/**
 * 由「远端变了的路径」拼出一棵**与整树等价**的树。
 *
 * ## 它凭什么等价
 *
 * 账本里记着每条路径上次同步时的 `remoteHash` —— 那正是「如果它没变，现在应该是什么」。
 * 所以：**账本里没进变更集的那些，用账本的 `remoteHash` 填回去**，
 * 变更集里的那几条用新值（或干脆不放，表示远端删了）。
 * 拼出来的树喂给 `planPull()`，判据与整树比对**逐条一致**，而代价只有变更条数量级。
 *
 * 这么做还有一个比「省流量」更重要的好处：
 * **删除只可能来自「远端显式说它删了」**（`changes` 的 `op: delete`），
 * 而不是「我列的树里没有它」—— 后者正是最危险的误删来源（§6.4 规则 7）。
 *
 * ## 什么时候**不能**用（返回 `null`，调用方退回整树）
 *
 * 只要有一条信息不全，就必须整树。宁可慢一次，不可漏一条：
 * 1. 账本里有 `imported && remoteHash === null` 的条目 —— 拼树时必须给它一个
 *    「没变」的标识，而它的远端标识**不是字符串**。硬塞一个假值会让
 *    `planPull` 判成「远端删了」→ **删本地文件**。这一条是硬风险，直接放弃。
 * 2. 变更集为空（调用方不该走到这里）或过大（> 200 条时逐条比对不如整树）。
 */
/**
 * 把 `changes` 里的 did 翻成**本机路径**，得到 `buildPartialTree()` 要的输入。
 *
 * 翻不出来就返回 `null`（调用方退回整树）。三种翻不出来的情况都必须放弃：
 * 1. `did` 既不在本机已知路径里、服务端也没带 `path`（E2EE 下常见）；
 * 2. 是更新但**没有内容标识** —— 那就无从判断「内容到底变没变」，
 *    硬拉一遍会把「只是 rev 变了」的文件也下载下来（每次别人同步都会触发）；
 * 3. 同一条路径在同一批里出现两次且标识不一致（远端重放过）—— 不猜，整树。
 */
export async function resolveChangedPaths(
  changes: { did: string; op: "add" | "update" | "delete"; path?: string; hash?: string }[],
  deps: SyncEngineDeps,
  localPaths: readonly string[],
): Promise<{ path: string; hash: string | null }[] | null> {
  const knownPaths = await deps.knownPaths(localPaths);
  const byDid = new Map<string, string>();
  for (const path of knownPaths) {
    const did = deps.didOf(path);
    if (!byDid.has(did)) byDid.set(did, path);
  }

  const seen = new Map<string, string | null>();
  for (const change of changes) {
    if (isMetaDid(change.did)) continue; // 元记录不是文件（见 `isMetaDid`）
    const path = change.path ?? byDid.get(change.did);
    if (path === undefined) return null;
    const hash = change.op === "delete" ? null : change.hash;
    if (change.op !== "delete" && hash === undefined) return null;
    const value = hash === undefined ? null : hash;
    if (seen.has(path)) {
      if (seen.get(path) !== value) return null; // 同一路径两个不同结论：不猜
      continue;
    }
    seen.set(path, value);
  }
  return [...seen.entries()].map(([path, hash]) => ({ path, hash }));
}

/**
 * `m:` 前缀的元记录（目前只有 `m:pathmap`，由 `pathMap.ts` 读写）。
 *
 * 引擎眼里它**不存在**：不推、不拉、不删，也不报进 `unknownDids` ——
 * 否则每一轮都会多出一条「认不出来」，而会话会为它反复重读对照表。
 */
export function isMetaDid(did: string): boolean {
  return did.startsWith("m:");
}

/** 冲突原因（与 `planPull` 的判定一一对应）。 */
type ConflictReason = "both-modified" | "deleted-locally-modified-remotely" | "deleted-remotely-modified-locally";

interface ConflictRow {
  path: string;
  reason: ConflictReason;
}

/** 严格解码 UTF-8；不是合法文本（图片等）就返回 `null`。 */
function decodeText(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * 本地与远端这一条是不是**只差格式**（换行符 / BOM / 末尾空行）。是就返回远端那一版，否则 `null`。
 *
 * 读不到、不是文本、解不开都算「不是」—— 拿不准就交给人裁决，绝不往「已同步」那边猜。
 * 推送撞 409 与拉取判出冲突两处共用这一份。
 */
async function readIfFormattingOnly(provider: SyncProvider, deps: SyncEngineDeps, path: string): Promise<ProviderReadResult | null> {
  /*
   * ★ 两边都要**先变明文**再比（M8）：E2EE 下 `readLocal` 给的是密文、`provider.read`
   * 给的也是密文 —— 直接 `decodeText` 必然失败，这条判定在 E2EE 下等于不存在。
   */
  const readPlain = deps.readLocalPlain ?? deps.readLocal;
  const did = deps.didOf(path);
  const [localBytes, remote] = await Promise.all([
    readPlain(path).catch(() => null),
    provider.read(did).catch(() => null),
  ]);
  if (localBytes === null || remote === null) return null;
  let remotePlain: Uint8Array;
  try {
    remotePlain = deps.decodeRemote === undefined ? remote.bytes : deps.decodeRemote(did, remote.bytes);
  } catch {
    return null;
  }
  const left = decodeText(localBytes);
  const right = decodeText(remotePlain);
  if (left === null || right === null || !isSameUpToFormatting(left, right)) return null;
  return remote;
}

/**
 * 把「仅格式不同」的冲突挑出来（它们在账本里收敛成「已同步」，不进冲突列表）。
 *
 * 只处理 `both-modified`：另外两种是「一边删了、一边改了」，
 * 那根本没有「两份文本」可比 —— 必须由人裁决。
 */
async function filterFormattingOnly(
  conflicts: ConflictRow[],
  context: {
    provider: SyncProvider;
    deps: SyncEngineDeps;
    /** 判成「只差格式」：交回远端那一版（标识 + 修订），由调用方记账。 */
    onFormattingOnly: (path: string, remote: ProviderReadResult) => void;
    log: (kind: "conflict", detail: { path: string; formattingOnly: true }) => void;
  },
): Promise<ConflictRow[]> {
  if (conflicts.length === 0) return [];
  const kept: ConflictRow[] = [];
  await runBounded(conflicts, 4, async (item) => {
    if (item.reason !== "both-modified") {
      kept.push(item);
      return;
    }
    const remote = await readIfFormattingOnly(context.provider, context.deps, item.path);
    if (remote === null) {
      kept.push(item);
      return;
    }
    context.onFormattingOnly(item.path, remote);
    context.log("conflict", { path: item.path, formattingOnly: true });
  });
  // 并发下顺序不定；排一下让界面稳定。
  return kept.sort((a, b) => a.path.localeCompare(b.path));
}
export function buildPartialTree(
  changed: { path: string; hash: string | null }[],
  ledger: SyncLedger,
  didOf: (path: string) => string,
): { entries: ProviderTreeEntry[]; truncated: boolean; cursor: string | null } | null {
  if (changed.length === 0 || changed.length > PARTIAL_CHANGE_LIMIT) return null;
  // 变更集里出现「远端标识不是字符串」的条目 ⇒ 拼树不成立（见模块头第 1 条）。
  for (const file of Object.values(ledger.files)) {
    if (file.imported && file.remoteHash === null) return null;
  }

  const changedByPath = new Map<string, string | null>();
  for (const item of changed) changedByPath.set(item.path, item.hash);

  // 上一轮就知道远端删了、还在等确认的：不能用账本把它们填回去（那等于忘了这次删除）。
  const deletedRemotely = pendingPullPaths(ledger);
  const entries: ProviderTreeEntry[] = [];
  for (const [path, file] of Object.entries(ledger.files)) {
    if (!file.imported) continue; // 只记账的条目：同步永不触碰它（与 planPull 的判据一致）
    if (file.remoteHash === null) continue;
    if (changedByPath.has(path) || deletedRemotely.has(path)) continue;
    // ★ `path` 必须带上：引擎稍后要把它从 did 反查回路径，而反查表只含「已知路径 ∪ 本地扫描」。
    //   新建/清空过的设备上那张表可能是空的 —— 那时没有 `path` 的条目会被当成 unknownDids 丢掉。
    entries.push({ did: didOf(path), path, hash: file.remoteHash, rev: file.rev ?? "" });
  }
  for (const [path, hash] of changedByPath) {
    if (hash === null) continue; // 远端删了 ⇒ 不进树 ⇒ planPull 走「远端删除」分支
    const known = ledger.files[path];
    // 只在账本里记账、从未物化过的路径：保持原语义，永远不因它落地。
    if (known !== undefined && !known.imported) continue;
    entries.push({ did: didOf(path), path, hash, rev: "" });
  }
  return { entries, truncated: false, cursor: null };
}

/**
 * **有界并发**跑一批条目：同一时刻最多 `limit` 个 worker 在飞，每条只被处理一次。
 *
 * 为什么不用 `Promise.all(items.map())`：那会把整批同时发出去。500 篇笔记
 * 一次性打 500 个请求，撞上服务端的账号限流（120/分钟）只会换来一片 429。
 *
 * 为什么安全：JS 单线程 + 每个 worker 的「读账本 → 写账本」之间**没有 await**
 * （写账本发生在响应回来之后的同步代码里），所以不会有两个 worker 同时改同一条。
 */
export async function runBounded<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  const width = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  /** 第一个失败（只留第一个：后面的是它的连锁反应，报出来只会淹没根因）。 */
  let failure: unknown = null;

  /*
   * ★★ 失败时**先收尾、再抛出**（M7）。
   *
   * 旧实现是 `Promise.all`：任何一个 worker 抛错就**立刻** reject，而其余 worker
   * 还在飞（它们甚至会继续领取新条目）。调用方（runner）看到 reject 就认为「这一轮结束了」，
   * 于是下一轮同步与上一轮的僵尸 worker **并发改同一个账本和同一批文件** ——
   * 账本记录与磁盘内容错位，症状是「拉下来的内容闪回旧版」。
   *
   * 现在：记下第一个错误、**停止领取新条目**、等所有 worker 收尾，最后才抛。
   * 「这一轮结束」的定义因此变成「所有 worker 都已经停下来」。
   */
  const workers = Array.from({ length: width }, async () => {
    for (;;) {
      if (failure !== null) return;
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      try {
        await worker(items[index]!, index);
      } catch (error) {
        if (failure === null) failure = error;
        return;
      }
    }
  });
  // workers 自己吞掉了错误（记在 `failure` 里），所以这里不会提前 reject。
  await Promise.all(workers);
  if (failure !== null) throw failure;
}

