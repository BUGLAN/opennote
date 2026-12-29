/**
 * 同步引擎的对外形状：一轮的输入、输出、外部依赖。实现见 `engine.ts`。
 */

import type { TrashedDiscard } from "../data/trash";
import type { ConflictKind } from "./conflicts";
import type { ItemFailure } from "./itemFailures";
import type { SyncProvider } from "./provider-types";
import type { SyncLedger } from "./state";

/** 引擎读到的一条本地文件。 */
export interface EngineLocalFile {
  path: string;
  hash: string;
  bytes: number;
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
  /**
   * 删本地一条（远端已确认删除）。`expected` 同 `writeLocal`；文件已经不在算删成功。
   *
   * `how`：`trash` = 笔记移进回收站（返回放在了哪里），附件和其他文件仍是直接删；
   * `delete` = 直接删，给「其实是改名」用。移不动就抛，不许退成直接删。
   */
  removeLocal: (path: string, expected: string | null, how: "trash" | "delete") => Promise<{ applied: true; trashPath?: string } | LocalChanged>;
  /** 冲突裁决前，把将被放弃的那一份**明文**存进这条路径的历史；存不上就抛。引擎自己不用它。 */
  saveDiscarded?: (path: string, plain: Uint8Array) => Promise<void>;
  /**
   * 本机已经没有这一篇：把放弃的那一份**明文**放进回收站，存进历史的那些也跟过去。放不进去就抛。
   * 不是笔记（附件等）返回 `null`，它只留在历史里。`previous` = 同一次裁决里上一回放的。
   */
  trashDiscarded?: (path: string, plain: Uint8Array, previous: TrashedDiscard | null) => Promise<TrashedDiscard | null>;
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
  /** 远端删了 ⇒ 本机跟着删掉的（笔记是移进了回收站）。 */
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
   * 上一轮的检查点。给了就先问「从那以后变了什么」，用变更更新账本里的远端视图；
   * 没给、或视图缺着 ⇒ 列一次整棵树（见 `remoteView.ts`）。两种情况之后走的是同一条路。
   */
  since?: string | null;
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
   * 把账本**立刻**落盘，写完才 resolve；写不进去就 reject（这一轮随之中止，还没推 / 没写的都不再动）。
   *
   * 引擎在发推送请求之前、把下载写进本机之前各调一次：要发 / 要写的是哪一版必须先记到盘上，
   * 见 `pendingPush.ts`、`pendingPull.ts`。
   * 不给 = 调用方不落盘（纯内存的用例）。
   */
  persistLedger?: () => Promise<void>;
}
