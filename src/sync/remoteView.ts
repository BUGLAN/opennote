/**
 * 一轮的第一步：弄清楚**远端现在有什么**。
 *
 * 账本里存着一份完整的远端视图（`SyncLedger.remoteView`：路径 → 哈希、修订号）。每一轮都从它出发：
 *
 * | 远端这边的情况 | 视图怎么来 |
 * | --- | --- |
 * | 从上一轮的游标到现在没有变更 | 直接用 |
 * | 有几条变更 | 把这几条盖上去 |
 * | 没有游标 / 没有视图（旧账本）/ 游标过期 / 变更没给全、认不出、太多 | 列整棵树，整份换掉 |
 * | 以前认不出的 did 现在认得出了（加密笔记本，对照表晚到） | 同上：视图里一直缺着它 |
 *
 * 三种来源得到的是同一种东西，之后的比对（`roundPlan.ts`）不分轮次。
 *
 * 视图里只有**认得出路径**的条目。认不出的 did 如实报进 `unknownDids`，不猜路径。
 * 加密笔记本把它们也存进账本，跟着变更增减：列整棵树同样认不出，不必为它们每轮都列。
 * 被忽略的路径也照记：忽略是本机的规则，比对时再滤掉，用户解除忽略后马上接得上。
 */

import { assertSafeRelative } from "../fs/paths";
import { SyncProviderError, type ProviderChange, type ProviderChanges, type ProviderTreeEntry, type SyncProvider } from "./provider-types";
import type { SyncEngineDeps, SyncOnceInput } from "./roundTypes";
import type { RemoteEntry, RemoteView } from "./state";

/** 这一轮看到的远端。 */
export interface RemoteState {
  view: RemoteView;
  /** 树没列全：视图里没有 ≠ 远端没有，不许推断删除，这份视图也不能存下来。 */
  truncated: boolean;
  /** 本轮**开始时**远端走到哪了，也就是这一轮的检查点。 */
  cursor: string | null;
  /** 远端此刻有、但认不出路径的（加密笔记本：含以前几轮留下的）：`did → 内容标识`。 */
  unknown: Readonly<Record<string, string>>;
  /** 服务端说游标过期。 */
  resynced: boolean;
}

/**
 * 从上一轮的检查点到现在，远端变了什么。`null` = 没法从变更得知，要列整棵树。
 *
 * ⚠️ **不要把 `changes()` 当事件流**：它是**部分有序**的，官方明确顺序不保证并要求客户端
 * **幂等**（§4.7 设计点 5）。它给的是每一条**现在**的样子，盖到视图上，盖几遍结果都一样。
 */
export async function askChanges(input: SyncOnceInput): Promise<ProviderChanges | null> {
  const { provider, ledger, deps } = input;
  const since = input.since ?? null;
  // 没有游标（第一次同步 / 重装 / 缓存被清）或没有视图 ⇒ 变更没有东西可以盖上去。宁可多列一次树，不能漏。
  if (since === null || ledger.remoteView === undefined) return null;
  // 加密笔记本的旧账本：以前有没有漏下认不出的，不知道。
  if (ledger.remote.cryptoMode === "user-key" && ledger.unknownDids === undefined) return null;
  try {
    const changes = await provider.changes({ since });
    deps.log?.("changes", { count: changes.changes.length, resync: changes.resync === true });
    return changes;
  } catch (error) {
    /*
     * `changes` 挂了就退回全树 —— 它是**优化**，不该让同步失败。
     * 但「密钥被轮换 / 被禁用」是另一回事：那必须往上抛，让状态栏说准
     * （§1.5 代价 2 的指定文案）。所以只有这一类继续抛。
     */
    if (error instanceof SyncProviderError && (error.code === "signed-out" || error.code === "disabled" || error.code === "forbidden")) throw error;
    deps.log?.("changes", { failed: true });
    return null;
  }
}

/** 取这一轮的远端视图。**不改账本**：换上新视图和算计划是同一步（见 `roundPlan.ts`）。 */
export async function fetchRemoteView(
  input: SyncOnceInput,
  changes: ProviderChanges | null,
  localPaths: readonly string[],
): Promise<RemoteState> {
  const { provider, ledger, deps } = input;
  const log = deps.log ?? (() => undefined);
  const logUnknown = (unknown: object): void => {
    const count = Object.keys(unknown).length;
    if (count > 0) log("tree", { unknownDids: count });
  };
  const known = ledger.remoteView;
  // 元记录（对照表）不是文件，由会话自己读，见 `pathMap.ts`。
  const fileChanges = (changes?.changes ?? []).filter((change) => !isMetaDid(change.did));
  const complete = changes !== null && changes.resync !== true && changes.truncated !== true;
  const encrypted = ledger.remote.cryptoMode === "user-key";
  const pending = encrypted ? (ledger.unknownDids ?? {}) : {};
  if (complete && known !== undefined) {
    if (fileChanges.length === 0 && Object.keys(pending).length === 0) {
      log("tree", { entries: Object.keys(known).length, truncated: false, changed: 0 });
      return { view: known, truncated: false, cursor: changes.cursor, unknown: {}, resynced: false };
    }
    const pathOf = await createPathResolver(deps, known, localPaths);
    const unknown = encrypted ? applyUnknown(pending, fileChanges, pathOf) : {};
    const readable = encrypted ? fileChanges.filter((change) => pathOf(change) !== null) : fileChanges;
    const view = unknown === null ? null : applyChanges(known, readable, pathOf, log);
    if (view !== null && unknown !== null) {
      log("tree", { entries: Object.keys(view).length, truncated: false, changed: fileChanges.length });
      logUnknown(unknown);
      return { view, truncated: false, cursor: changes.cursor, unknown, resynced: false };
    }
    log("changes", { partialUnavailable: true });
  }

  const tree = await fetchWholeTree(provider, input.maxFiles);
  log("tree", { entries: tree.entries.length, truncated: tree.truncated });
  const pathOf = await createPathResolver(deps, known ?? {}, localPaths);
  const view: RemoteView = {};
  const unknown: Record<string, string> = {};
  let unsafe = 0;
  for (const entry of tree.entries) {
    if (isMetaDid(entry.did)) continue;
    const path = pathOf(entry);
    if (path === "unsafe") unsafe += 1;
    else if (path === null) unknown[entry.did] = entry.hash;
    else view[path.path] = { hash: entry.hash, rev: entry.rev, ...(entry.size === undefined ? {} : { size: entry.size }) };
  }
  // 树没列全：没列到的那些不能当成没有了。
  if (tree.truncated) {
    const listed = new Set(tree.entries.map((entry) => entry.did));
    for (const [did, hash] of Object.entries(pending)) if (!listed.has(did)) unknown[did] = hash;
  }
  logUnknown(unknown);
  if (unsafe > 0) log("tree", { rejectedPaths: unsafe });
  return { view, truncated: tree.truncated, cursor: tree.cursor, unknown, resynced: changes?.resync === true };
}

/** did 对应的路径；`null` = 认不出；`"unsafe"` = 服务端给的路径不能用。 */
type PathResolver = (item: { did: string; path?: string }) => { path: string } | "unsafe" | null;

/**
 * `did → path` 有两个来源，按可靠性排序：
 *
 * 1. **本机已知路径**（本轮扫描 ∪ 账本 ∪ 对照表 ∪ 上一份视图），各算一次 did 反查。
 *    E2EE 下 did 是 HMAC、不可逆，这是唯一的办法。
 * 2. **provider 带回来的 `path`**（仅明文模式）—— 新设备上本机一个路径都没有，只靠第 1 条会把整棵树
 *    判成「认不出来」→ 两边各写一份、互不可见。它来自网络，**必须过 `assertSafeRelative`**：
 *    不能因为「provider 说它安全」就拿去写盘。
 */
async function createPathResolver(deps: SyncEngineDeps, known: RemoteView, localPaths: readonly string[]): Promise<PathResolver> {
  const index = new Map<string, string>();
  for (const path of new Set([...(await deps.knownPaths(localPaths)), ...localPaths, ...Object.keys(known)])) {
    const did = deps.didOf(path);
    if (!index.has(did)) index.set(did, path);
  }
  return ({ did, path: given }) => {
    const path = index.get(did);
    if (path !== undefined) return { path };
    if (given === undefined) return null;
    try {
      return { path: assertSafeRelative(given) };
    } catch {
      return "unsafe";
    }
  };
}

/**
 * 变更超过这个条数，就直接列整树。
 *
 * 变更里不带文件大小，下载只能都按小文件分批；一大批里混着几个大附件时，慢线路上整批会超时。
 * 整树只要 1~2 个分页请求，而且带大小。
 */
export const PARTIAL_CHANGE_LIMIT = 200;

/**
 * 把变更盖到视图上（返回新的一份）。有一条信息不全就返回 `null`，由调用方列整棵树 —— 宁可慢一次，不可漏一条：
 *
 * 1. `did` 认不出来（E2EE 下常见）；
 * 2. 是更新但**没有内容标识** —— 无从判断「内容到底变没变」；
 * 3. 同一条路径在同一批里出现两次且结论不一致 —— 不猜；
 * 4. 太多（见 `PARTIAL_CHANGE_LIMIT`）。
 *
 * 一条路径只有在变更**明说**它被删时才会从视图里去掉（§6.4 规则 7）。
 */
export function applyChanges(
  view: RemoteView,
  changes: readonly ProviderChange[],
  pathOf: PathResolver,
  log: NonNullable<SyncEngineDeps["log"]> = () => undefined,
): RemoteView | null {
  if (changes.length > PARTIAL_CHANGE_LIMIT) return null;
  const seen = new Map<string, string | null>();
  for (const change of changes) {
    const resolved = pathOf(change);
    if (resolved === null) return null;
    if (resolved === "unsafe") {
      log("tree", { rejectedPaths: 1 });
      continue;
    }
    const hash = change.op === "delete" ? null : change.hash;
    if (hash === undefined) return null;
    const before = seen.get(resolved.path);
    if (before !== undefined && before !== hash) return null;
    seen.set(resolved.path, hash);
  }
  const next: RemoteView = { ...view };
  for (const [path, hash] of seen) {
    if (hash === null) delete next[path];
    // 自己推上去的那几条会再看见一次：同一版，修订号和大小都留着。
    else if (next[path]?.hash !== hash) next[path] = { hash, rev: null } satisfies RemoteEntry;
  }
  return next;
}

/**
 * 加密笔记本：把变更盖到「认不出的 did」上。新出现的加进去，明说被删的、这一批里认得出的去掉。
 *
 * `null` = 要列整棵树：留着的里面有一条现在认得出了（视图里缺它，变更里也不会再有），
 * 或者同一条在同一批里结论不一致、没带内容标识。
 */
function applyUnknown(pending: Readonly<Record<string, string>>, changes: readonly ProviderChange[], pathOf: PathResolver): Record<string, string> | null {
  /** `null` = 被删了。 */
  const seen = new Map<string, string | null>();
  for (const change of changes) {
    const hash = change.op === "delete" ? null : change.hash;
    if (hash === undefined) return null;
    const before = seen.get(change.did);
    if (before !== undefined && before !== hash) return null;
    seen.set(change.did, hash);
  }
  const next: Record<string, string> = {};
  for (const [did, hash] of Object.entries(pending)) {
    if (seen.has(did)) continue;
    if (pathOf({ did }) !== null) return null;
    next[did] = hash;
  }
  for (const change of changes) {
    const hash = seen.get(change.did);
    if (typeof hash === "string" && pathOf(change) === null) next[change.did] = hash;
  }
  return next;
}

/** 一页列树最多取多少条。服务端 `clampLimit` 的上限是 2000。 */
const TREE_PAGE_SIZE = 1000;

/**
 * 翻页上限（防御无限循环）。
 *
 * 1000 条/页 × 50 页 = 5 万条 —— 远超单个笔记本的合理规模（本项目护栏
 * `MAX_SYNC_ENTRIES` 是 2 万）。真的撞到这里说明服务端没有前进（`startKey`
 * 语义被改坏），此时**如实报 truncated**，让删除推断继续被挂起，而不是假装取全了。
 */
const TREE_MAX_PAGES = 50;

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
 * `m:` 前缀的元记录（目前只有 `m:pathmap`，由 `pathMap.ts` 读写）。
 *
 * 引擎眼里它**不存在**：不推、不拉、不删，也不报进 `unknownDids` ——
 * 否则每一轮都会多出一条「认不出来」，而会话会为它反复重读对照表。
 */
function isMetaDid(did: string): boolean {
  return did.startsWith("m:");
}
