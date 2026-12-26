/**
 * **只改大小写的改名**（`Readme.md → README.md`、`笔记/A → 笔记/a`）。
 *
 * ## 为什么它要单独处理
 *
 * 引擎把「折叠大小写后同名」的一组路径当成碰撞整组隔离：macOS / Windows 上它们是同一个
 * 物理文件，逐条落盘会互相覆盖。但**改名途中**也会同时出现两个名字 —— 旧名还在账本和远端、
 * 新名只在本机（或者反过来）。那不是两个文件，隔离它的后果是改名永远到不了另一台设备。
 *
 * 这里只负责把「改名」从「碰撞」里认出来。认的依据是**三方视图**，不看内容：
 *
 * | 本机 | 远端 | 账本 | 判为 |
 * | --- | --- | --- | --- |
 * | 只有新名 | 只有旧名，且仍是账本那一版 | 旧名有基线 | 本机改了名 → 远端删旧名、推新名 |
 * | 只有旧名 | 只有新名 | 旧名有基线 | 别处改了名 → 本机文件跟着改名 |
 *
 * 其余一律仍是碰撞。尤其是**没有基线**的那种（两台设备各自建了 `readme.md` / `README.md`），
 * 那是两份真不同的文件，猜哪个是改名都会丢掉另一份。
 *
 * ## 为什么本机那一侧是「改名」而不是「写新名 + 删旧名」
 *
 * 大小写不敏感的磁盘上，先写新名再删旧名会把刚写的那一份删掉（两个名字是同一个文件）；
 * 而先删再写，中间断一下本机就少一篇。直接改名没有这个窗口，本机还没推的修改也跟着走。
 *
 * ## `diskPaths`：目录的写法是整个目录共用的
 *
 * 文件夹改大小写在远端是一篇一篇到的，而大小写不敏感的磁盘上目录只有一种写法。于是中途必然有
 * 「远端还叫 `docs/b.md`、磁盘上已经是 `Docs/b.md`」（或反过来）的文件。把它们当成本机改名推上去，
 * 就会和正在改名的那台设备抢着推，甚至把改名推回去。所以这种差别记进账本，扫描时换回账本里的名字。
 */

import { foldCaseKey, parentPath } from "../../shared/paths";
import type { SyncLedger, SyncLedgerFile } from "./state";

export interface CaseRename {
  from: string;
  to: string;
}

export interface CaseRenameView {
  /** 本机扫描到的路径。 */
  local: ReadonlySet<string>;
  /** 远端**现存**的路径 → 内容标识。 */
  remote: ReadonlyMap<string, string>;
  /** `remote` 里没有 = 远端真的没有（树被截断时为假，什么都不推断）。 */
  remoteComplete: boolean;
  /** `local` 里没有 = 本机真的没有（有目录读不到时为假，不丢账本条目）。 */
  localComplete: boolean;
  /** 不参与同步的路径。 */
  ignored: (path: string) => boolean;
}

export interface CaseRenames {
  /** 本机改了名：远端要删 `from`、推 `to`。 */
  local: CaseRename[];
  /** 别的设备改了名：本机的 `from` 要改成 `to`。 */
  remote: CaseRename[];
  /** 两边都已经是新名、只有账本还记着旧名：把基线挪过去，内容照常比对。 */
  settled: CaseRename[];
  /** 本机和远端都已经没有、只剩账本记着的旧名。 */
  stale: string[];
}

/** 真的同步过的条目。为冲突临时补的占位（`remoteHash: null`）不算基线。 */
function isBaseline(file: SyncLedgerFile | undefined): file is SyncLedgerFile {
  if (file === undefined || !file.imported || file.remoteHash === null) return false;
  // 挂着别的冲突时，改名和那条冲突分不开，留给用户。
  return file.pendingConflict === undefined || file.pendingConflict.kind === "case-fold-collision";
}

/**
 * 没列树的那一轮（远端自上次以来没变），远端有什么只能从账本推：
 * 冲突里记下的远端标识比基线新，没有才用基线。
 */
export function remoteIdFromLedger(file: SyncLedgerFile | undefined): string | null {
  if (file === undefined) return null;
  return file.pendingConflict?.remoteId ?? file.remoteHash;
}

export function findCaseRenames(ledger: SyncLedger, view: CaseRenameView): CaseRenames {
  const out: CaseRenames = { local: [], remote: [], settled: [], stale: [] };
  if (!view.remoteComplete) return out;

  const groups = new Map<string, Set<string>>();
  for (const path of [...view.local, ...view.remote.keys(), ...Object.keys(ledger.files)]) {
    if (view.ignored(path)) continue;
    const key = foldCaseKey(path);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, new Set([path]));
    else group.add(path);
  }

  for (const group of groups.values()) {
    if (group.size < 2) continue;
    // 只记账、从未落地的条目（`imported: false`）同步永不触碰，整组保持原判。
    if ([...group].some((path) => ledger.files[path]?.imported === false)) continue;

    const locals = [...group].filter((path) => view.local.has(path));
    const remotes = [...group].filter((path) => view.remote.has(path));
    const gone = [...group].filter((path) => !view.local.has(path) && !view.remote.has(path));
    if (gone.length > 0) {
      if (!view.localComplete || locals.length + remotes.length === 0) continue;
    }
    const here = locals[0];
    const there = remotes[0];
    if (locals.length === 1 && remotes.length === 1 && here === there && here !== undefined && !isBaseline(ledger.files[here])) {
      const bases = gone.filter((path) => isBaseline(ledger.files[path]));
      if (bases.length === 1) {
        out.settled.push({ from: bases[0]!, to: here });
        out.stale.push(...gone.filter((path) => path !== bases[0]));
        continue;
      }
    }
    out.stale.push(...gone);
    if (locals.length !== 1 || remotes.length !== 1 || here === undefined || there === undefined || here === there) continue;

    const hereFile = ledger.files[here];
    const thereFile = ledger.files[there];
    if (isBaseline(thereFile) && !isBaseline(hereFile)) {
      if (thereFile.remoteHash === view.remote.get(there)) out.local.push({ from: there, to: here });
    } else if (isBaseline(hereFile) && !isBaseline(thereFile)) {
      out.remote.push({ from: here, to: there });
    }
  }
  return out;
}

/**
 * 将要落到本机的**新文件**所在的各级目录里，哪些要先核对磁盘上的大小写（由浅到深）。
 *
 * 别的设备给文件夹改大小写时，这一轮可能只看到「旧的删了」、下一轮才看到「新的来了」：
 * 磁盘上留着一个旧写法的空目录，新文件写进去仍是旧写法，下一轮就会被当成本机又改回去了。
 *
 * 目录里还有同步着的文件时不动它 —— 那个写法可能正是用户刚改的。
 */
export function foldersToAlign(downloads: readonly string[], local: ReadonlySet<string>): string[] {
  const occupied = folderSpellings(local);
  const out = new Set<string>();
  for (const path of downloads) {
    for (let dir = parentPath(path); dir !== ""; dir = parentPath(dir)) {
      if (!occupied.has(foldCaseKey(dir))) out.add(dir);
    }
  }
  return [...out].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
}

/** 本机文件所在的各级目录：折叠键 → 磁盘上的写法。 */
function folderSpellings(local: Iterable<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const path of local) {
    for (let dir = parentPath(path); dir !== ""; dir = parentPath(dir)) out.set(foldCaseKey(dir), dir);
  }
  return out;
}

/** 扫描结果换回账本里的名字（见模块头 `diskPaths`）。不改账本。 */
export function toLedgerPaths<T extends { path: string }>(ledger: SyncLedger, files: readonly T[]): T[] {
  const diskPaths = Object.entries(ledger.diskPaths ?? {});
  if (diskPaths.length === 0) return [...files];
  const onDisk = new Set(files.map((file) => file.path));
  const names = new Map<string, string>();
  for (const [path, actual] of diskPaths) if (!onDisk.has(path) && ledger.files[path] !== undefined) names.set(actual, path);
  return files.map((file) => {
    const path = names.get(file.path);
    return path === undefined ? file : { ...file, path };
  });
}

/** 磁盘上已经不是那个写法的记录去掉：再变一次就是用户自己改的了。扫描不完整时不要调。 */
export function pruneDiskPaths(ledger: SyncLedger, onDisk: ReadonlySet<string>): void {
  if (ledger.diskPaths === undefined) return;
  for (const [path, actual] of Object.entries(ledger.diskPaths)) {
    if (onDisk.has(path) || !onDisk.has(actual) || ledger.files[path] === undefined) delete ledger.diskPaths[path];
  }
  if (Object.keys(ledger.diskPaths).length === 0) delete ledger.diskPaths;
}

/** 跟着改了目录名之后，被一起带走、自己还没轮到改名的那些文件记进 `diskPaths`。 */
export function recordCarriedFiles(ledger: SyncLedger, before: ReadonlySet<string>, after: ReadonlySet<string>): void {
  const appeared = new Map([...after].filter((path) => !before.has(path)).map((path) => [foldCaseKey(path), path]));
  for (const path of Object.keys(ledger.files)) {
    const actual = appeared.get(foldCaseKey(path));
    const previous = ledger.diskPaths?.[path] ?? path;
    if (actual === undefined || actual === path || !before.has(previous) || after.has(previous)) continue;
    (ledger.diskPaths ??= {})[path] = actual;
  }
}

/** 新文件写进一个已有的、写法不同的目录时，它在磁盘上会叫什么。 */
export function diskSpeller(local: Iterable<string>): (path: string) => string {
  const spellings = folderSpellings(local);
  return (path) => {
    for (let dir = parentPath(path); dir !== ""; dir = parentPath(dir)) {
      const actual = spellings.get(foldCaseKey(dir));
      if (actual !== undefined) return `${actual}${path.slice(dir.length)}`;
    }
    return path;
  };
}
