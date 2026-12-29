/**
 * 同步账本：`.opennote/sync.json`。
 *
 * ## 它与另外两样东西的分工（**三者职责不同，都要有**）
 *
 * | 记什么 | 存在哪 | 回答什么问题 |
 * | --- | --- | --- |
 * | 每路径的内容标识 + `rev` + `did` | **这里**（`.opennote/sync.json`） | 「**我**改没改」 |
 * | 游标 cursor | 远端 `_local/device-<deviceId>` | 「**我拉到哪了**」 |
 * | `did` ↔ `path` 映射 | **这里**（`bids`，见下） | 「这个 did 是本机哪个文件」 |
 *
 * 基线**不能**只放内存、也**不能**只放远端：它必须跟着笔记本目录走（换台机器拷过去，
 * 「我改没改」的判据也跟着走）。游标则**不能**只放本地 —— 它不跨端，重装就丢（G8）。
 * `deviceId` 更**绝不能**放这里（会让两台设备共用一个 `_local` 检查点，见 `device.ts`）。
 *
 * ## `did` ↔ `path` 为什么不存成 `did → path`
 *
 * 它**存成 `path → bid`**（bid = 账本本地的整数编号）。两边各有用处：
 *
 * - **`path → bid` 让 E2EE 或 provider 换实现时不必重加密**（改 did 方案不动账本）；
 * - **反查是本机的、一次性的**：启动时把所有 path 算一遍 did，建成 `did → path` 的内存表
 *   即可。它是**本机解密结果**，所以用内存表而不是再存一份持久反查表
 *   （多一份持久化的反查表 = 多一处会与事实不一致的地方）。
 *
 * 路径改名 → `bid` **保持不变**（`renamePath`）。这让「改名」在账本层面是可追踪的，
 * 而不是「旧的没了、来了个新的」。
 *
 * ## 为什么不用路径当键存 did
 *
 * 因为**路径会变**。用路径当键时，改名会让旧键消失、新键出现 —— 于是基线里那一条的
 * `remoteHash`/`rev` 就丢了，下一次同步会把「改名」误判成「删除 + 新增」。
 * `bid` 就是为了让「同一条内容换个名字」这件事在账本里**看得见**。
 * （E2EE 下改名必然换 did，这一层救不了 did —— 但至少账本知道那是同一条内容。）
 *
 * ## 落盘闸门
 *
 * 写之前过 `assertSafeLocalMetaPayload()`（`boundary.ts`）：**凭据材料与本机专属字段
 * 一律不许进笔记本目录**。这是红线 3 在账本这一处的机械化落点。
 */

import { assertSafeRelative, joinPath, META_DIR } from "../fs/paths";
import type { FileSystemBackend } from "../fs/types";
import type { ConflictKind } from "./conflicts";
import { assertSafeLocalMetaPayload } from "./boundary";
import type { CryptoMode } from "../../shared/contract";
import type { PendingPull } from "./pendingPull";
import type { PendingPush } from "./pendingPush";

/** 账本文件（`.opennote/sync.json`）。与 `.opennote/github.json`（旧的手动通道）**互相独立，绝不合并**。 */
export const SYNC_META_FILE = joinPath(META_DIR, "sync.json");

/**
 * 账本 schema 版本；结构变了就 +1，并在 `readSyncLedger()` 里给旧版本一条迁移路径。
 *
 * - 1：没有 `remoteView`。读进来时其余字段原样带上，视图留空 ⇒ 首轮列一次整棵树补上，迁移就完成了。
 * - 2：加上 `remoteView`。
 */
export const SYNC_LEDGER_VERSION = 2;

/** 读得懂的旧版本。更早 / 更新的一律当成没有账本。 */
const READABLE_VERSIONS: readonly unknown[] = [1, SYNC_LEDGER_VERSION];

/** 一条路径的同步事实。 */
export interface SyncLedgerFile {
  /**
   * 同一条内容的**稳定本地编号**（bid = baseline id）。
   *
   * 改名/移动时**保持不变**，于是「同一条内容换个名字」在账本里是可追踪的。
   * 它**不是** did：did 是 provider 那一侧的概念（E2EE 下改名必然换 did）。
   */
  bid: number;
  /** 上次同步时**本地**那一版的内容标识（明文 sha256 / E2EE 的 `ehash`）。 */
  localHash: string | null;
  /** 上次同步时**远端**那一版的内容标识 —— 也就是 `put` 的 CAS 依据。 */
  remoteHash: string | null;
  /** provider 那一侧的修订标识（`opennote` = CouchDB `_rev`）。 */
  rev: string | null;
  /** 我们有没有把这一条写到本地。`false` = 只在账本里记账，同步永不触碰它。 */
  imported: boolean;
  /** 上次同步时间（毫秒）；诊断与控制台展示用。 */
  syncedAt: number;
  /**
   * **还没裁决**的冲突（引擎侧「只报不猜」的落地）。
   *
   * 为什么必须落在账本里（而不是只放在某一轮的返回值里）：
   * - 推送时撞上的冲突，下一轮的比对不一定判得出来；
   * - 用户还没来得及裁决，界面已经看不到它了 —— 一条冲突不该因为"下一轮没事发生"而蒸发。
   *
   * 只要它还在，引擎就**不推也不删**这条路径；用户裁决（`resolution.ts`）或冲突自然消解
   * （本地/远端任一侧变成了别的版本）时，这个字段会被清掉。
   */
  pendingConflict?: {
    kind: ConflictKind;
    localId: string | null;
    remoteId: string | null;
    /** 第一次/最近一次发现它的时间（毫秒）。 */
    at: number;
    /** 这一对版本已经取来比过、不是「只差格式」：不用每一轮都再取一次远端正文。 */
    formatChecked?: true;
  };
}

/** 远端一条路径现在是哪一版。 */
export interface RemoteEntry {
  hash: string;
  /** provider 的修订标识；`null` = 不知道（变更里不带它）。 */
  rev: string | null;
  /** 大小（列树时带回来的）；下载分批用，没有就按小文件算。 */
  size?: number;
}

/**
 * 远端视图：远端**现在**有哪些路径、各是哪一版（见 `remoteView.ts`）。
 *
 * 与 `files` 的分工：`files[path].remoteHash` 是「上次两边一致时远端是哪一版」，这里是「远端此刻是哪一版」。
 * 两者不同 = 有东西还没拉下来，或者正挂着冲突。
 */
export type RemoteView = Record<string, RemoteEntry>;

export interface SyncLedgerRemote {
  /** 同步服务地址（不含尾部斜杠）。 */
  baseUrl: string;
  notebookId: string;
  /** 这个笔记本在远端的加密模式（模式不匹配就拒绝同步，§3.2）。 */
  cryptoMode: CryptoMode;
  /** 上次见到的协议版本（运行期闸门用，§11.3 第 2 条纪律）。 */
  protocolVersion: number;
}

/** `push` = 本机删了、云端还在；`pull` = 云端删了、本机还在。 */
export type DeletionSide = "push" | "pull";
export type DeletionDecision = "delete" | "restore";

/** 删除保护拦下的一条（见 `deletionGuard.ts`）。 */
export interface PendingDeletion {
  side: DeletionSide;
  path: string;
  /** 用户已经点了哪个，等下一轮同步执行；没有 = 还没决定。 */
  decision?: DeletionDecision;
}

export interface SyncLedger {
  version: number;
  remote: SyncLedgerRemote;
  /** 下发 bid 的计数器；只增不减。 */
  nextBid: number;
  /** `path → 该路径当前那一版的 bid`。 */
  bids: Record<string, number>;
  /** `path → 同步事实`。 */
  files: Record<string, SyncLedgerFile>;
  /**
   * 完整的远端视图。没有 = 不知道远端有什么（旧账本、上次树没列全），下一轮列整棵树。
   *
   * 三条规矩，保证它与 `files`、游标不错位（中途落盘、崩溃、单条失败都成立）：
   * 1. 不比基线旧：凡是把远端某一版记进 `files`，同一步里就更新视图（`alignBaseline` / `dropBaseline`）；
   * 2. 可以比基线新：一轮开头先换上新视图，之后逐条追上。中途断了，差的那些下一轮照样看得见；
   * 3. 可以比游标新：从旧游标重问一遍变更，同一条再盖一次，结果不变。
   */
  remoteView?: RemoteView;
  /**
   * 远端有、但还认不出是哪条路径的 did（只有加密笔记本记它；与 `remoteView` 同一步更新，合起来才是远端的全部）。
   *
   * 游标已经越过它们，之后的变更里不会再出现，所以必须落盘：等对照表到了，靠它知道还缺东西（见 `remoteView.ts`）。
   * `did → 内容标识`，不带文件名 —— 两样都和服务端看到的一样。标识用来认改名：旧名删了、新名还认不出时，靠它知道内容还在。
   *
   * 加密笔记本没有它 = 不知道缺不缺（旧账本），下一轮列整棵树；一条都没有时是空对象。
   */
  unknownDids?: Record<string, string>;
  /** `path → 已经发出去、还没确认的推送`（见 `pendingPush.ts`）；没有时整个字段不存在。 */
  pendingPushes?: Record<string, PendingPush>;
  /** `path → 正要写进本机、还没记账的拉取`（见 `pendingPull.ts`）；没有时整个字段不存在。 */
  pendingPulls?: Record<string, PendingPull>;
  /**
   * 与本机游标配对的版本号（见 `cursor.ts`「账本被还原成旧备份怎么办」）。
   *
   * 只由 `advanceCursor()` 改。旧账本没有它 ⇒ 下一轮走一次全树，之后就有了。
   */
  cursorVersion?: string;
  /** 删除保护拦下、还没执行的删除。没有时整个字段不出现。 */
  pendingDeletions?: PendingDeletion[];
  /**
   * `path → 磁盘上的真名`，只记与 `path` 差大小写的那些（见 `caseRename.ts` 的 `diskPaths` 一节）。
   *
   * 大小写不敏感的磁盘上一个目录只有一种写法：跟着别的设备给目录改了名，里面还没轮到改名的
   * 文件也换了写法。记下来才分得清「这是我们改的」和「用户改的」—— 后者要推，前者不能推。
   */
  diskPaths?: Record<string, string>;
}

export interface CreateLedgerInput {
  baseUrl: string;
  notebookId: string;
  cryptoMode: CryptoMode;
  protocolVersion: number;
}

/** 服务地址的**规范形式**：去掉首尾空白与尾部斜杠。 */
export function stripBaseUrlSlashes(value: string): string {
  return String(value).trim().replace(/\/+$/, "");
}

/**
 * 账本记的远端身份，与当前配置**是不是同一个**。
 *
 * ## 为什么是一条独立的、可测的判定（而不是 appSync 里的一串 `&&`）
 *
 * 判错的代价不对称：判「是同一个」错了，最多多比一轮；判「不是」错了，会**丢掉基线**
 * 然后全量重推 —— 用户看到的是「每次打开应用都同步好几分钟」（真机事故）。
 * 而 baseUrl 有不只一种等价写法（尾部斜杠、首尾空白），逐字比较必然踩。
 */
export function isSameRemote(
  recorded: { baseUrl: string; notebookId: string; cryptoMode: CryptoMode },
  current: { baseUrl: string; notebookId: string; cryptoMode: CryptoMode },
): boolean {
  return (
    stripBaseUrlSlashes(recorded.baseUrl) === stripBaseUrlSlashes(current.baseUrl) &&
    recorded.notebookId === current.notebookId &&
    recorded.cryptoMode === current.cryptoMode
  );
}

export function createSyncLedger(input: CreateLedgerInput): SyncLedger {
  return {
    version: SYNC_LEDGER_VERSION,
    remote: {
      baseUrl: stripBaseUrlSlashes(input.baseUrl),
      notebookId: input.notebookId,
      cryptoMode: input.cryptoMode,
      protocolVersion: input.protocolVersion,
    },
    nextBid: 1,
    bids: {},
    files: {},
  };
}

/** 账本里挂着的删除：形状不对的条目不认（手改过的文件不该变成一次删除）。 */
function readPendingDeletions(value: unknown): PendingDeletion[] {
  if (!Array.isArray(value)) return [];
  return (value as Partial<PendingDeletion>[]).flatMap((item) => {
    if (item === null || typeof item !== "object" || typeof item.path !== "string") return [];
    if (item.side !== "push" && item.side !== "pull") return [];
    const decision = item.decision === "delete" || item.decision === "restore" ? { decision: item.decision } : {};
    return [{ side: item.side, path: item.path, ...decision }];
  });
}

/** 没记账的拉取：形状不对的条目不认 —— 不认只是多问一次，认错会盖掉本机的改动。 */
function readPendingPulls(value: unknown): Record<string, PendingPull> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, Partial<PendingPull> | null>).filter(
      ([, item]) =>
        typeof item?.hash === "string" &&
        (item.base === null || typeof item.base === "string") &&
        (item.diskPath === undefined || typeof item.diskPath === "string"),
    ),
  ) as Record<string, PendingPull>;
}

/** 远端视图：有一条形状不对就整份不要（当成没有，下一轮列整棵树），不拿残缺的视图去推断删除。 */
function readRemoteView(value: unknown): RemoteView | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  for (const [path, entry] of Object.entries(value as Record<string, Partial<RemoteEntry> | null>)) {
    if (typeof entry?.hash !== "string" || !(entry.rev === null || typeof entry.rev === "string")) return undefined;
    try {
      assertSafeRelative(path);
    } catch {
      return undefined;
    }
  }
  return value as RemoteView;
}

/** 认不出的 did：形状不对就整份不要（当成不知道，下一轮列整棵树）。 */
function readUnknownDids(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return Object.values(value).every((hash) => typeof hash === "string") ? (value as Record<string, string>) : undefined;
}

/**
 * 读账本。文件不存在 / 读不动 / 不是合法 JSON / 版本不认识 → `null`。
 *
 * **不抛**：没有账本 = 「这个笔记本还没开始同步」，是一次正常状态，不是错误。
 * 结构不对时按「没有账本」处理（`null`）而不是猜着修 —— 带着可疑账本同步比重新开始更危险。
 */
export async function readSyncLedger(target: FileSystemBackend): Promise<SyncLedger | null> {
  let raw: string;
  try {
    if (!(await target.exists(SYNC_META_FILE))) return null;
    raw = await target.readText(SYNC_META_FILE);
  } catch (error) {
    console.warn("[opennote] 读不到同步账本", error);
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<SyncLedger>;
    if (!READABLE_VERSIONS.includes(parsed.version)) return null;
    if (!parsed.remote || typeof parsed.remote !== "object") return null;
    const remote = parsed.remote as Partial<SyncLedgerRemote>;
    if (typeof remote.baseUrl !== "string" || typeof remote.notebookId !== "string") return null;
    if (remote.cryptoMode !== "none" && remote.cryptoMode !== "user-key") return null;
    if (!parsed.bids || typeof parsed.bids !== "object") return null;
    if (!parsed.files || typeof parsed.files !== "object") return null;
    const pendingDeletions = readPendingDeletions(parsed.pendingDeletions);
    const pendingPulls = readPendingPulls(parsed.pendingPulls);
    const remoteView = parsed.version === SYNC_LEDGER_VERSION ? readRemoteView(parsed.remoteView) : undefined;
    const unknownDids = readUnknownDids(parsed.unknownDids);
    return {
      version: SYNC_LEDGER_VERSION,
      remote: {
        baseUrl: remote.baseUrl,
        notebookId: remote.notebookId,
        cryptoMode: remote.cryptoMode,
        protocolVersion: typeof remote.protocolVersion === "number" ? remote.protocolVersion : 0,
      },
      nextBid: typeof parsed.nextBid === "number" && parsed.nextBid > 0 ? parsed.nextBid : 1,
      bids: parsed.bids as Record<string, number>,
      files: parsed.files as Record<string, SyncLedgerFile>,
      ...(remoteView === undefined ? {} : { remoteView }),
      ...(unknownDids === undefined ? {} : { unknownDids }),
      ...(parsed.pendingPushes === undefined ? {} : { pendingPushes: parsed.pendingPushes }),
      ...(Object.keys(pendingPulls).length > 0 ? { pendingPulls } : {}),
      ...(typeof parsed.cursorVersion === "string" ? { cursorVersion: parsed.cursorVersion } : {}),
      ...(pendingDeletions.length > 0 ? { pendingDeletions } : {}),
      ...(parsed.diskPaths && typeof parsed.diskPaths === "object" ? { diskPaths: parsed.diskPaths as Record<string, string> } : {}),
    };
  } catch (error) {
    console.warn("[opennote] 同步账本不是合法 JSON，按「还没开始同步」处理", error);
    return null;
  }
}

/**
 * 写账本。**落盘前先过边界闸门**（凭据 / `deviceId` / did 映射一律不许进来）。
 *
 * 抛而不是警告：这些东西一旦写进笔记本目录，就会被导出、被 `.git` 带走、被同步出去，
 * 事后很难收回来。
 */
export async function writeSyncLedger(target: FileSystemBackend, ledger: SyncLedger): Promise<void> {
  assertSafeLocalMetaPayload(ledger, "同步账本 .opennote/sync.json");
  for (const path of Object.keys(ledger.files)) {
    // 账本里的路径也必须是合法的相对路径（防有人手工改出一个越界路径，下一次同步替它写盘）。
    assertSafeRelative(path);
  }
  await target.mkdir(META_DIR).catch(() => undefined);
  await target.writeText(SYNC_META_FILE, `${JSON.stringify(ledger, null, 2)}\n`);
}

/* ------------------------------------------------------------- bid 的分配 */

/** 取这条路径的 bid；没有就分配一个（**同一路径的 bid 一旦分配就固定**）。 */
export function bidForPath(ledger: SyncLedger, path: string): number {
  const existing = ledger.bids[path];
  if (typeof existing === "number") return existing;
  const bid = ledger.nextBid;
  ledger.nextBid += 1;
  ledger.bids[path] = bid;
  return bid;
}

/** 把一条路径挪到另一个名字上，**bid 保持不变**（改名/移动）。 */
export function renamePath(ledger: SyncLedger, from: string, to: string): void {
  const bid = ledger.bids[from];
  const file = ledger.files[from];
  delete ledger.bids[from];
  delete ledger.files[from];
  if (bid !== undefined) ledger.bids[to] = bid;
  if (file !== undefined) ledger.files[to] = file;
}

/* ------------------------------------------------------- 基线与远端视图 */

/** 刚从远端得知这条路径现在是哪一版（`null` = 没有了）。还没有视图时不记：半份视图比没有更危险。 */
export function noteRemote(ledger: SyncLedger, path: string, entry: { hash: string; rev: string | null } | null): void {
  const view = ledger.remoteView;
  if (view === undefined) return;
  if (entry === null) {
    delete view[path];
    return;
  }
  const known = view[path];
  view[path] = known?.hash === entry.hash
    ? { ...known, rev: entry.rev ?? known.rev }
    : { hash: entry.hash, rev: entry.rev };
}

/** 本机这一版与远端这一版配成一对，记成新的基线。冲突标记随之去掉。**不碰远端视图**，平常用 `alignBaseline`。 */
export function setBaseline(
  ledger: SyncLedger,
  path: string,
  sides: { localHash: string; remote: { hash: string; rev: string | null } },
  syncedAt: number,
): void {
  ledger.files[path] = {
    bid: ledger.files[path]?.bid ?? bidForPath(ledger, path),
    localHash: sides.localHash,
    remoteHash: sides.remote.hash,
    rev: sides.remote.rev,
    imported: true,
    syncedAt,
  };
}

/** 两边**此刻**对上了：记成新的基线，远端视图也跟到这一版。 */
export function alignBaseline(
  ledger: SyncLedger,
  path: string,
  sides: { localHash: string; remote: { hash: string; rev: string | null } },
  syncedAt: number,
): void {
  setBaseline(ledger, path, sides, syncedAt);
  noteRemote(ledger, path, sides.remote);
}

/** 两边都没有这一条了：基线去掉（`bid` 保留）。 */
export function dropBaseline(ledger: SyncLedger, path: string): void {
  delete ledger.files[path];
  noteRemote(ledger, path, null);
}
