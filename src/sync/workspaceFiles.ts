/**
 * 把「一个工作区的文件」适配成引擎要的那几个回调。
 *
 * ## 为什么要有这一层
 *
 * `engine.ts` 刻意只依赖**几个回调**，不 import `library.ts`（那有 3500 行、
 * 牵着 React store 与一堆状态），所以引擎能在 node 里跑纯用例。
 * 那么「真实文件系统 + 忽略规则 + 加密模式」这三件事总要有人拼起来 —— 就是这个文件。
 *
 * ## 它守的三条
 *
 * ### ① **同步范围 = 忽略规则，不多不少**（红线 8）
 *
 * §3.11 红线 8 的原话是同步范围**只**由忽略规则决定。
 * 所以 `listLocal()` 是**唯一**的入口，而它一定会过 `shouldSkipEntry()` ——
 * 没有第二条「顺手也同步一下」的路径。
 *
 * ### ② **内置集先判，命中就直接排除，不再看 `.gitignore`**（§3.11）
 *
 * 这是 §3.11 明确的一条：「如果用户在 `.gitignore` 里写 `!/.git/`，
 * **必须被拒绝** —— 同步 `.git/` 会跨设备搬 `objects`/`index`，**把仓库搞坏**」。
 * 判定顺序由 `ignore.ts` 的 `shouldSkipEntry()` 保证，这里**不许**自己再实现一遍。
 *
 * ### ③ 明文与 E2EE 的差别**只在这一层**
 *
 * - 明文：`hash = sha256(bytes)`，`did = idForPath(path)`（可逆，服务端看得到路径）
 * - E2EE：`hash = HMAC(macKey, sha256(bytes))`，`did = HMAC(idKey, NFC(path))`（不可逆）
 *
 * 引擎**不知道**自己在哪种模式下 —— 它只拿到 `hashOf` 与 `didOf` 两个回调。
 * 这是刻意的：加密模式不该渗透进同步算法。
 */

import { sha256 } from "@noble/hashes/sha2.js";
import type { TrashedDiscard } from "../data/trash";
import { assertSafeRelative, isShownAsNote } from "../fs/paths";
import type { CryptoMode } from "../../shared/contract";
import { normalizeNfc, normalizePath } from "../../shared/paths";
import { decryptContent, didForPath, didForPlainPath, ehashOf, encryptContent, notebookKeysFrom, type NotebookKeys } from "./crypto";
import type { EngineLocalFile, LocalChanged, SyncEngineDeps } from "./engine";
import { itemFailure, UndecryptableError, type ItemFailure } from "./itemFailures";
import type { HashCache } from "./hashCache";
import { shouldSkipEntry, type IgnoreRules } from "./ignore";
import { toHex } from "./accountKey";

/** 一条待判定/读取的本地条目（`isDir` 用来让目录规则生效）。 */
export interface LocalEntry {
  /** 工作区**相对**路径。 */
  path: string;
  isDir: boolean;
  /**
   * 文件大小 / 修改时间（目录上不可靠，见 `FileSystemBackend.stat` 的说明）。
   *
   * 这两个字段只服务一件事：**让哈希缓存能判「这个文件没变」**。
   * 没有它们就必须把每个文件读一遍才算得出哈希（见 `hashCache.ts` 模块头）。
   */
  size?: number;
  mtimeMs?: number;
}

/** 对单个文件的读写。 */
export interface SyncFileAccess {
  read(path: string): Promise<Uint8Array>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  remove(path: string): Promise<void>;
  /** 把一篇笔记连同它的历史移进回收站，返回放在了哪里（见 `data/trash.ts`）；移不动就抛。`bytes` = 它现在的内容。 */
  trash(path: string, bytes: Uint8Array): Promise<string>;
  /**
   * 文件元数据（**可选**）。给了才能让「拉取落地后」的那一条也进哈希缓存 ——
   * 否则刚拉下来的文件下一轮会被当成「本地改了」再读一遍重算哈希。
   */
  stat?(path: string): Promise<{ size: number; mtimeMs: number } | null>;
}

/**
 * 这一层需要的文件系统能力。
 *
 * 刻意做成「列出全部条目」而不是「递归遍历」：遍历是各后端自己的事
 * （node 用 `readdir`、FSA 用 handle、OPFS 用另一套），
 * 而**同步相关的逻辑只有过滤与哈希** —— 那才是这里值得测的部分。
 */
export interface SyncFileBackend extends SyncFileAccess {
  /** 列出工作区里**全部**条目（含被忽略的；过滤是本层的事）。 */
  list(): Promise<LocalEntry[]>;
  /**
   * 同 `list()`，但**如实报告读不到的目录**（H3）。
   *
   * 给了它，引擎就能区分「这个目录真的空了」与「这一轮我没看全」——
   * 后者绝不允许推断删除。没给（测试替身 / 老适配器）= 这一轮扫全了。
   */
  listWithIssues?(): Promise<{ entries: LocalEntry[]; unreadable: { path: string; message: string }[] }>;
  /**
   * 把一个文件改成**只差大小写**的另一个名字，磁盘上的真名（含各级目录）也要变过去。
   * 没给（测试替身 / 老适配器）= 做不到，引擎会把这种改名留作大小写碰撞。
   */
  renameCase?(from: string, to: string): Promise<void>;
  /** 磁盘上已有的目录若只与 `dir` 的最后一段差大小写，就改成 `dir` 的写法；没有这个目录就什么都不做。 */
  alignFolderCase?(dir: string): Promise<void>;
  /**
   * 占住这条路径再执行 `run`：「核对磁盘 + 写」期间应用自己的保存插不进来。
   * 没给（测试替身：没有别人会同时写）= 直接执行。
   */
  exclusive?<T>(path: string, run: (files: SyncFileAccess) => Promise<T>): Promise<T>;
  /** 把冲突裁决中放弃的那一份存进这条路径的历史（见 `fs/history.ts`）；存不上就抛。 */
  saveDiscarded?(path: string, bytes: Uint8Array): Promise<void>;
  /** 本机已经没有这一篇：把放弃的那一份放进回收站（见 `data/trash.ts` 的 `placeDiscardedInTrash`）。 */
  trashDiscarded?(path: string, bytes: Uint8Array, previous: TrashedDiscard | null): Promise<TrashedDiscard>;
}

export interface WorkspaceEngineOptions {
  backend: SyncFileBackend;
  /** 已经编译好的忽略规则（`createIgnoreRules(gitignoreText)`）。 */
  rules: IgnoreRules;
  cryptoMode: CryptoMode;
  /** E2EE 时必须给：本笔记本的密钥（`deriveNotebookKey(encRoot, notebookId)`）。 */
  notebookKey?: Uint8Array;
  /**
   * 笔记本 id。**E2EE 时必须给** —— 它是内容 AAD 的一半（§3.9 第 1 条），
   * 少了它就没法加密/解密（而不是「可以先不绑」）。
   */
  notebookId: string;
  /** 本轮扫描到的本地路径，交给调用方与账本、pathMap 合并；不要为此再列目录。 */
  knownPaths: (localPaths: readonly string[]) => Promise<string[]>;
  /**
   * 本地内容哈希缓存（**可选**，见 `hashCache.ts`）。
   *
   * 给了它之后，`listLocal()` 只对「size 或 mtime 变过的文件」重算哈希；
   * 没给就是每次全读全算（正确，但慢）。传入的是**同一个对象**，
   * 本层原地更新它，由调用方负责落盘。
   */
  hashCache?: HashCache;
  log?: SyncEngineDeps["log"];
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let index = 0; index < a.byteLength; index += 1) if (a[index] !== b[index]) return false;
  return true;
}

function isUsablePath(path: string): boolean {
  try {
    assertSafeRelative(path);
    return true;
  } catch {
    return false;
  }
}

/** 规范化 + 过滤：给出「这个工作区里**该同步**的文件」。 */
export function selectSyncableEntries(entries: LocalEntry[], rules: IgnoreRules): LocalEntry[] {
  const out: LocalEntry[] = [];
  for (const entry of entries) {
    // 路径先规范化，再交给忽略判定 —— 否则 `.git/./config` 这类写法会绕过内置集。
    const normalized = normalizePath(entry.path);
    if (normalized === "") continue;
    if (shouldSkipEntry(rules, normalized, entry.isDir)) continue;
    // 目录本身不进「该同步的文件」列表（同步的是内容）。
    if (entry.isDir) continue;
    // ★ size / mtime 一路带下去：哈希缓存靠它们判「没变」，见 `hashCache.ts`。
    out.push({
      path: normalized,
      isDir: false,
      ...(entry.size === undefined ? {} : { size: entry.size }),
      ...(entry.mtimeMs === undefined ? {} : { mtimeMs: entry.mtimeMs }),
    });
  }
  return out;
}

/**
 * 造出引擎要的那几个回调。
 *
 * 返回值**就是** `SyncEngineDeps`，可以直接喂给 `syncOnce()`。
 */
export function createWorkspaceEngineDeps(options: WorkspaceEngineOptions): SyncEngineDeps {
  const e2ee = options.cryptoMode === "user-key";
  if (e2ee && !options.notebookKey) {
    // 早失败：到写盘那一刻才报「密钥没给」会让用户以为同步成功了。
    throw new Error("E2EE 模式必须提供 notebookKey");
  }
  if (e2ee && !options.notebookId) {
    // 同理：`notebookId` 是内容 AAD 的一半，少了它加密是**做不了**的（不是「可以先不绑」）。
    throw new Error("E2EE 模式必须提供 notebookId（内容 AAD 要用）");
  }
  const keys: NotebookKeys | null = options.notebookKey ? notebookKeysFrom(options.notebookKey) : null;

  /** 内容标识：明文 `sha256`，E2EE `ehash`（HMAC —— 服务端看不出两篇是否相同，§3.9 第 2 条）。 */
  const hashOf = async (bytes: Uint8Array): Promise<string> => {
    if (keys) return ehashOf(keys, bytes);
    return toHex(sha256(bytes));
  };

  /** `path → did`。两种模式用**同一套**路径规范化（见 `crypto.ts` 的说明）。 */
  const didOf = (path: string): string => {
    if (keys) return didForPath(keys, path);
    return didForPlainPath(path);
  };

  /** 缓存（可能是 `undefined` = 调用方没开）。 */
  const cache: HashCache | undefined = options.hashCache;

  const exclusive = <T>(path: string, run: (files: SyncFileAccess) => Promise<T>): Promise<T> =>
    options.backend.exclusive === undefined ? run(options.backend) : options.backend.exclusive(path, run);

  /** 磁盘上**此刻**的内容；没有这个文件 = `null`。不走哈希缓存：这是动用户文件前的最后一道核对。 */
  const currentBytes = async (files: SyncFileAccess, path: string): Promise<Uint8Array | null> => {
    const present = files.stat === undefined
      ? (await options.backend.list()).some((entry) => !entry.isDir && normalizePath(entry.path) === path)
      : (await files.stat(path)) !== null;
    return present ? files.read(path) : null;
  };

  /**
   * 刚写下去的那一条进哈希缓存，免得下一轮再读一遍。
   *
   * 先取元数据、再读回来比对字节：应用以外的程序可能紧接着又写了一次，那时元数据是**它那一版**的，
   * 配上我们的哈希就等于告诉下一轮扫描「没变过」，那次修改永远不会被推送。对不上（或读不到）就不缓存。
   */
  const cacheWritten = async (files: SyncFileAccess, path: string, bytes: Uint8Array, hash: string): Promise<void> => {
    if (cache === undefined) return;
    delete cache.entries[path];
    const stats = await files.stat?.(path).catch(() => null);
    if (!stats || stats.size !== bytes.byteLength) return;
    const onDisk = await files.read(path).catch(() => null);
    if (onDisk === null || !sameBytes(onDisk, bytes)) return;
    cache.entries[path] = { size: stats.size, mtimeMs: stats.mtimeMs, hash };
  };

  /**
   * 过滤 + 算哈希（`listLocal` 与 `listLocalDetailed` 共用这一份，别写两遍）。
   *
   * 某一个文件读不出来只影响它自己：记进 `failed`，其余照常。
   */
  const hashEntries = async (entries: LocalEntry[]): Promise<{ files: EngineLocalFile[]; failed: ItemFailure[] }> => {
      const failed: ItemFailure[] = [];
      /*
       * 名字里有反斜杠的（只有 macOS / Linux 建得出来）不能往下走：规范化会把它当成目录分隔符，
       * `a\\b.md` 变成 `a/b.md` —— 那是另一个文件。
       */
      const usable = entries.filter((entry) => {
        if (!entry.path.includes("\\")) return true;
        if (!entry.isDir && !shouldSkipEntry(options.rules, entry.path, false)) {
          failed.push({ path: entry.path, stage: "read", message: "名字里有反斜杠，别的设备上建不出这个文件", retryable: false });
        }
        return false;
      });
      const syncable = selectSyncableEntries(usable, options.rules);
      const out: EngineLocalFile[] = [];
      for (const entry of syncable) {
        /*
         * ★ 缓存命中就直接用上次的哈希，**不读文件**。
         *
         * 这是「改一个字不再扫全库」的落点：500 篇笔记时，一次保存触发的同步
         * 从「读 500 个文件 + 算 500 次 sha256」降到「只读改了的那一个」。
         *
         * 判据是 `(size, mtimeMs)` 同时相等；缺任何一个就退回重算（宁可慢，不可错）。
         */
        const cached = cache?.entries[entry.path];
        if (
          cached !== undefined &&
          entry.size !== undefined &&
          entry.mtimeMs !== undefined &&
          cached.size === entry.size &&
          cached.mtimeMs === entry.mtimeMs
        ) {
          out.push({ path: entry.path, hash: cached.hash, bytes: entry.size });
          continue;
        }
        let bytes: Uint8Array;
        try {
          bytes = await options.backend.read(entry.path);
        } catch (error) {
          // 名字本身就不能用的（例如带冒号），再试多少次都一样。
          failed.push({ ...itemFailure(entry.path, "read", error), retryable: isUsablePath(entry.path) });
          continue;
        }
        const hash = await hashOf(bytes);
        if (cache !== undefined && entry.size !== undefined && entry.mtimeMs !== undefined) {
          cache.entries[entry.path] = { size: entry.size, mtimeMs: entry.mtimeMs, hash };
        }
        out.push({ path: entry.path, hash, bytes: bytes.length });
      }
      if (cache !== undefined) {
        // 剪掉已经不在盘上的路径，否则缓存只增不减（删了很多照片之后会很大）。
        const alive = new Set(syncable.map((entry) => entry.path));
        for (const path of Object.keys(cache.entries)) {
          if (!alive.has(path)) delete cache.entries[path];
        }
      }
      return { files: out, failed };
  };

  return {
    listLocal: async () => (await hashEntries(await options.backend.list())).files,
    /*
     * ★ 带「扫描是否完整」的那一版（H3）：后端报出读不到的目录时，引擎会因此
     * **挂起删除推断**（只挂起删除，新增/修改照常 —— 一个被占用的目录不该让整个笔记本停摆）。
     */
    listLocalDetailed: async () => {
      const scan = await (options.backend.listWithIssues?.() ?? options.backend.list().then((entries) => ({ entries, unreadable: [] })));
      return { ...(await hashEntries(scan.entries)), unreadable: scan.unreadable };
    },
    hashOf,
    didOf,
    knownPaths: options.knownPaths,
    /*
     * ★ 忽略判定的**唯一入口**再给引擎一份（红线 8）。
     *
     * 扫描侧（`listLocal`）已经过滤过了，但引擎还要用它对齐**账本视图**与**远端树** ——
     * 只过滤扫描会出现「账本有、扫描没有 ⇒ 推墓碑」和「远端有、本地忽略 ⇒ 又拉下来」。
     */
    isIgnored: (path) => shouldSkipEntry(options.rules, path, false),
    /*
     * ★★ `readLocal` / `writeLocal` 在 E2EE 下**必须**加解密。
     *
     * 这里是整条链路上最容易漏的一层，而且漏了**不会有任何报错**：
     * 引擎只管「读一条、发出去」，它不知道也不该知道加解密
     * （那正是它只依赖 `hashOf`/`didOf` 两个回调的原因）。
     *
     * 所以如果这一层直通，`did` 与 `ehash` 都是密文模式的（看起来完全正确），
     * 而**正文以明文发了出去**。`session.test.ts` 里那条
     * 「远端看不到明文正文」的用例就是专门咬这个的 —— 它第一次跑就红了。
     */
    /*
     * ★★ **给人看的明文**（M8）。
     *
     * `readLocal` 的契约是「**要发出去的**字节」—— E2EE 下必须密文；
     * 而冲突预览 / 「仅格式不同」的判定要的是「**磁盘上的**那一份」（E2EE 下本来就是明文，
     * 加密只发生在发出去之前）。两者混用会造成：预览读出来是密文 ⇒ 严格 UTF-8 解码失败 ⇒
     * 界面显示「本机这一份读不出来」。
     */
    readLocalPlain: async (path) => options.backend.read(normalizeNfc(normalizePath(path))),
    /** 把**远端**字节解成明文（E2EE 时解密；明文模式直通）。 */
    decodeRemote: (did, bytes) => (keys ? decryptContent(keys, did, options.notebookId, bytes) : bytes),
    readLocal: async (path) => {
      const normalized = normalizeNfc(normalizePath(path));
      const raw = await options.backend.read(normalized);
      if (!keys) return raw;
      return encryptContent(keys, didOf(normalized), options.notebookId, raw);
    },
    writeLocal: async (path, bytes, expected) => {
      const normalized = normalizeNfc(normalizePath(path));
      // 解不开就**抛**（绝不要把密文当明文写到盘上 —— 那会把笔记静默变成乱码）。
      let plain = bytes;
      if (keys) {
        try {
          plain = decryptContent(keys, didOf(normalized), options.notebookId, bytes);
        } catch (error) {
          throw new UndecryptableError(error);
        }
      }
      const hash = await hashOf(plain);
      return exclusive(normalized, async (files) => {
        const bytesOnDisk = await currentBytes(files, normalized);
        const current = bytesOnDisk === null ? null : await hashOf(bytesOnDisk);
        // 盘上已经是要写的那一份：不用写，也不算冲突。
        if (current === hash) return { applied: true, hash };
        if (current !== expected) return { applied: false, currentHash: current } satisfies LocalChanged;
        await files.write(normalized, plain);
        await cacheWritten(files, normalized, plain, hash);
        return { applied: true, hash };
      });
    },
    removeLocal: async (path, expected, how) => {
      const normalized = normalizeNfc(normalizePath(path));
      return exclusive(normalized, async (files) => {
        const bytes = await currentBytes(files, normalized);
        let trashPath: string | undefined;
        // 已经没有了：要的就是这个结果。
        if (bytes !== null) {
          const current = await hashOf(bytes);
          if (current !== expected) return { applied: false, currentHash: current } satisfies LocalChanged;
          // 附件和其他文件放进回收站也看不见，直接删。
          if (how === "trash" && isShownAsNote(normalized, bytes.byteLength)) trashPath = await files.trash(normalized, bytes);
          else await files.remove(normalized);
        }
        delete cache?.entries[normalized];
        return { applied: true, ...(trashPath === undefined ? {} : { trashPath }) };
      });
    },
    ...(options.backend.saveDiscarded === undefined
      ? {}
      : { saveDiscarded: (path: string, plain: Uint8Array) => options.backend.saveDiscarded!(normalizeNfc(normalizePath(path)), plain) }),
    ...(options.backend.trashDiscarded === undefined
      ? {}
      : {
          trashDiscarded: async (path: string, plain: Uint8Array, previous: TrashedDiscard | null) => {
            const normalized = normalizeNfc(normalizePath(path));
            return isShownAsNote(normalized, plain.byteLength) ? options.backend.trashDiscarded!(normalized, plain, previous) : null;
          },
        }),
    ...(options.backend.renameCase === undefined
      ? {}
      : {
          renameLocalCase: async (from: string, to: string) => {
            const source = normalizeNfc(normalizePath(from));
            const target = normalizeNfc(normalizePath(to));
            await options.backend.renameCase!(source, target);
            // 缓存跟着走：内容没变，不必为改个名字重读一遍（mtime 变了的后端会自己重算）。
            const cached = cache?.entries[source];
            if (cache !== undefined && cached !== undefined) {
              delete cache.entries[source];
              cache.entries[target] = cached;
            }
          },
        }),
    ...(options.backend.alignFolderCase === undefined
      ? {}
      : { alignLocalFolderCase: (dir: string) => options.backend.alignFolderCase!(normalizeNfc(normalizePath(dir))) }),
    ...(options.log === undefined ? {} : { log: options.log }),
  };
}
