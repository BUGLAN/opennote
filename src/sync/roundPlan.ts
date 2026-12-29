/**
 * 一轮的第二步：算出**这一轮要做什么**。纯函数：不发请求、不碰磁盘、不改传进来的账本。
 *
 * 输入三样：账本（上次两边一致时的样子）、本机扫描、远端视图（`remoteView.ts`，每一轮都是完整的）。
 * 输出是一份动作清单，加上「动手之前账本该先改成什么样」（`plan.ledger`，由调用方换上）。
 *
 * ## 谁先谁后
 *
 * 1. 整理账本：清掉旧墓碑；上一轮其实写成了、推成了的先认账（`pendingPull.ts`、`pendingPush.ts`）；换上新的远端视图；
 * 2. 只改大小写的改名：别的设备改了名 ⇒ 先返回 `follow-renames`，本机跟着改完名、重新扫描后**再算一次**；
 * 3. 大小写碰撞整组隔离；挂着的冲突重新核对；执行用户点过的「恢复」；
 * 4. `planPush` / `planPull` 三方比对，再减去不该动的；
 * 5. 推送侧的删除过一遍删除保护。
 *
 * 拉取侧的删除保护不在这里：它要看这一轮**真的拉下来**了哪些新文件（改名的另一半），
 * 只能等下载做完再判，见 `roundExecute.ts`。
 */

import { findCaseFoldCollisions } from "../../shared/paths";
import { diskSpeller, findCaseRenames, pruneDiskPaths, type CaseRename } from "./caseRename";
import { markConflict } from "./commit";
import type { ConflictKind } from "./conflicts";
import { recheckConflict } from "./conflictRecheck";
import { applyRestores, guardDeletions, pendingPullPaths } from "./deletionGuard";
import { applyTruncationGuard, planPull, planPush, type BaselineLike } from "./diff";
import { nameLocal, type LocalScan } from "./localScan";
import { settlePendingPulls } from "./pendingPull";
import { settlePendingPushes } from "./pendingPush";
import type { RemoteState } from "./remoteView";
import type { EngineConflict, EngineLocalFile, SyncLogEvent } from "./roundTypes";
import { alignBaseline, renamePath, type RemoteEntry, type SyncLedger } from "./state";

export interface PlanInput {
  /** 只读：改动都写在 `plan.ledger` 里。 */
  ledger: SyncLedger;
  scan: LocalScan;
  remote: Pick<RemoteState, "view" | "truncated" | "unknown">;
  ignored: (path: string) => boolean;
  now: number;
  /** 本机能不能只改大小写地改名。不能（或已经跟着改过一次了）⇒ 按碰撞列出来。 */
  canFollowRenames: boolean;
  /** 刚才想跟着改名、没改成的：这一轮两个名字都不动。 */
  stalledRenames?: readonly CaseRename[];
}

/** 要推的一条。 */
export interface PlannedPush {
  file: EngineLocalFile;
  /** 本机只改了大小写：推之前先删远端的这个旧名。 */
  renamedFrom?: string;
}

export interface PlannedPull {
  path: string;
  /** 远端这一版的标识。 */
  sha: string;
  size?: number;
}

/** 先让本机跟着别的设备改名（只差大小写），再重新扫描、重新算。 */
export interface FollowRenamesPlan {
  step: "follow-renames";
  ledger: SyncLedger;
  renames: CaseRename[];
}

export interface RoundPlan {
  step: "run";
  /** 动手之前的账本：已经换上新的远端视图，确定的冲突和「其实已经一致」的也都记好了。 */
  ledger: SyncLedger;
  /** 本机这一轮的样子（账本里的名字）。 */
  local: ReadonlyMap<string, EngineLocalFile>;
  /** 在盘上、但读不出来的。 */
  unreadable: ReadonlySet<string>;
  scanIncomplete: boolean;
  /** 远端树没列全。 */
  truncated: boolean;

  /* 冲突（账本里已经记好，不用再动）。`compare` 要先取远端正文看是不是只差格式，才知道算不算冲突。 */
  collisions: EngineConflict[];
  conflicts: EngineConflict[];
  compare: EngineConflict[];
  /** 之前就挂着、这一轮的比对没有重新判出来的。 */
  stillPending: EngineConflict[];

  push: PlannedPush[];
  deleteRemote: string[];
  download: PlannedPull[];
  /** 远端删了、本机没动过的；执行前还要过删除保护。 */
  deleteLocal: string[];

  /** 因为没扫全 / 树没列全而挂起的删除。 */
  suspendedPushDeletes: string[];
  suspendedDeletes: string[];
  /** 删除保护拦下的（推送侧）。 */
  heldPushDeletes: string[];
  heldMessage: string | null;

  /** 有远端的改动因为本机那份读不出来而没做：游标不能前进。 */
  pullIncomplete: boolean;
  /** 用户点过「确认删除」的。 */
  confirmedDeletes: ReadonlySet<string>;
  /** 这一轮在恢复的路径。 */
  restoring: string[];
  /** 这一轮从远端新来的路径（账本里原本没有）：拉取侧认「改名」要用。 */
  freshFromRemote: ReadonlySet<string>;
  totalKnown: number;
  /** 新文件写进一个已有的、写法不同的目录时，它在磁盘上会叫什么。 */
  spellOnDisk: (path: string) => string;
  logs: SyncLogEvent[];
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

/** 可以随便改的一份账本：条目都是新的，改它不影响原来那份。 */
function draftOf(ledger: SyncLedger, remote: PlanInput["remote"]): SyncLedger {
  const draft: SyncLedger = {
    ...ledger,
    bids: { ...ledger.bids },
    files: Object.fromEntries(
      Object.entries(ledger.files).map(([path, file]) => [
        path,
        file.pendingConflict === undefined ? { ...file } : { ...file, pendingConflict: { ...file.pendingConflict } },
      ]),
    ),
    remoteView: { ...remote.view },
  };
  // 没列全的树不能存成视图：下一轮要重新列，而不是拿残缺的一份去叠变更。
  if (remote.truncated) delete draft.remoteView;
  if (ledger.remote.cryptoMode === "user-key") draft.unknownDids = { ...remote.unknown };
  if (ledger.pendingPushes !== undefined) draft.pendingPushes = structuredClone(ledger.pendingPushes);
  if (ledger.pendingPulls !== undefined) draft.pendingPulls = structuredClone(ledger.pendingPulls);
  if (ledger.pendingDeletions !== undefined) draft.pendingDeletions = ledger.pendingDeletions.map((item) => ({ ...item }));
  if (ledger.diskPaths !== undefined) draft.diskPaths = { ...ledger.diskPaths };
  return draft;
}

export function planRound(input: PlanInput): RoundPlan | FollowRenamesPlan {
  const { scan, ignored, now, remote: { truncated } } = input;
  const ledger = draftOf(input.ledger, input.remote);
  const logs: SyncLogEvent[] = [];
  /** 有目录读不到 ⇒ 禁止推断删除（H3）。 */
  const scanIncomplete = scan.unreadable.length > 0;

  /* ------------------------------------------------------------ 三份输入 */

  /*
   * ★ 忽略路径在引擎里**双向不存在**（红线 8）：本地扫描（`scanLocal` 已经滤过）、账本、远端都要过滤。
   * 少过滤一个就会出现「账本有、扫描没有 ⇒ 推墓碑」或「远端有、本地忽略 ⇒ 又拉下来写盘」。
   * 账本里的条目原样保留：用户解除忽略后能自然恢复。
   */
  const remote = new Map<string, RemoteEntry>(Object.entries(input.remote.view).filter(([path]) => !ignored(path)));
  /** 磁盘上的真名；`localFiles` 则是账本里的名字，两者只在目录大小写上可能不同（见 `diskPaths`）。 */
  const onDisk = new Set([...scan.files, ...scan.failed].map((file) => file.path));
  // 上一轮写进了本机但没记下来的，先认成基线（见 `pendingPull.ts`）；它可能补上磁盘上的真名，所以要在换名字之前。
  const pulledLate = settlePendingPulls(ledger, remote, { scan, now, ignored });
  if (pulledLate.length > 0) logs.push({ kind: "pull", detail: { confirmedLate: pulledLate.length } });
  if (!scanIncomplete) pruneDiskPaths(ledger, onDisk);
  const named = nameLocal(ledger, scan);
  const unreadable = named.unreadableFiles;
  let localFiles = named.localFiles;
  const stalled = input.stalledRenames ?? [];
  for (const { from, to } of stalled) {
    localFiles = localFiles.filter((file) => file.path !== from);
    unreadable.add(from).add(to);
  }
  const local = new Map(localFiles.map((file) => [file.path, file]));

  /* ------------------------------------------------------------ 整理账本 */

  /*
   * ★ **旧版本留下的删除墓碑**：`imported: true` + `localHash: null` + 本地没有、也没挂冲突。
   *
   * 旧引擎删完远端之后把这种条目留在账本里，于是它们每一轮都被判成「本地删了」再 DELETE 一次。
   * 新引擎删完就去掉条目，但已有账本里的存货要在这里清 —— 不能指望「再 DELETE 一次、收到 410 再去掉」：
   * 存货多于删除保护阈值时整批会被拦下，永远清不掉，还会挂一条「要删除 N 个文件，请确认」的假提示。
   *
   * 直接去掉是安全的：`localHash: null` 说明本机从没记下过它的内容，本地也确实没有它，
   * 所以既没有「本地删除」要推，也没有本地内容会丢。远端若还有它，按「远端新增」拉下来，正是想要的。
   * 本地没扫全时不动（读不到的目录里可能正躺着它）。
   */
  for (const [path, file] of Object.entries(ledger.files)) {
    if (file.imported && file.localHash === null && file.pendingConflict === undefined && !local.has(path) && !unreadable.has(path) && !ignored(path) && !scanIncomplete) {
      delete ledger.files[path];
    }
  }

  // 上一轮推成功了但没等到确认的，先按成功记账（见 `pendingPush.ts`）；必须在比对之前。
  const confirmedLate = settlePendingPushes(ledger, remote, { now, ignored });
  if (confirmedLate.length > 0) logs.push({ kind: "push", detail: { confirmedLate: confirmedLate.length } });

  // 改名完成后的旧占位不再代表任何现存文件，先清掉；否则它会与改名后的另一条继续「碰撞」，永远解不开。
  if (!truncated) {
    for (const [path, file] of Object.entries(ledger.files)) {
      if (file.pendingConflict?.kind === "case-fold-collision" && !local.has(path) && !remote.has(path)) delete ledger.files[path];
    }
  }

  /* --------------------------------------------------- 只改大小写的改名 */

  /*
   * 判据见 `caseRename.ts`。别的设备改了名：先让本机文件和账本跟着改名，再重新扫描、重新算 ——
   * 后面只看改名之后的样子，于是「顺带改了内容」「本机还有没推的修改」都落回普通的单边 / 两边修改。
   * 本机改了名：推送时先删远端旧名、再推新名。
   */
  const caseRenames = findCaseRenames(ledger, {
    local: new Set([...local.keys(), ...unreadable]),
    remote: new Map([...remote].map(([path, entry]) => [path, entry.hash])),
    remoteComplete: !truncated,
    localComplete: !scanIncomplete,
    ignored,
  });
  if (input.canFollowRenames && caseRenames.remote.length > 0) return { step: "follow-renames", ledger, renames: caseRenames.remote };
  for (const { from, to } of caseRenames.settled) {
    renamePath(ledger, from, to);
    delete ledger.files[to]!.pendingConflict;
  }
  for (const path of caseRenames.stale) delete ledger.files[path];
  /** 新名 → 旧名。 */
  const localRenames = new Map(caseRenames.local.map(({ from, to }) => [to, from]));
  for (const { from, to } of caseRenames.local) {
    delete ledger.files[from]!.pendingConflict;
    delete ledger.files[to]; // 以前误报碰撞时补的占位
  }

  /*
   * ★ 折叠碰撞是**落盘之前的硬闸门**，不是普通的“两边都改”。
   *
   * macOS / Windows 的磁盘把 `README.md` 与 `readme.md` 指向同一个物理文件；
   * 若逐条拉取，后一条会覆盖前一条，而账本仍会留下两条。检测必须同时看远端、
   * 本地扫描与账本：任一侧单独看都可能漏掉。
   */
  const caseFoldPaths = caseFoldCollisionPaths([
    ...remote.keys(),
    ...local.keys(),
    ...unreadable,
    ...Object.keys(ledger.files).filter((path) => !ignored(path)),
  ]);
  // 没改成名的已经列在失败清单里，不再报成碰撞；以前就挂着碰撞的照旧列着。
  for (const { from, to } of [...caseRenames.local, ...stalled.filter((item) => ledger.files[item.to] === undefined)]) {
    caseFoldPaths.delete(from);
    caseFoldPaths.delete(to);
  }

  /* --------------------------------------------- 挂着的冲突、等确认的删除 */

  /*
   * ★★ **还没裁决的冲突**（N1）：只该被"列出来"，绝不能被推 / 删。
   * 两边已经是同一份、或有一边又变了 ⇒ 去掉标记，由下面的比对重新判；其余的仍然挂着，挡在推送之外。
   */
  const blocked = new Set<string>();
  for (const [path, file] of Object.entries(ledger.files)) {
    const pending = file.pendingConflict;
    if (pending === undefined) continue;
    if (pending.kind === "case-fold-collision") {
      // 碰撞是**路径集合**的事实，不看内容；仍在碰撞组里就一直挡住。
      if (caseFoldPaths.has(path)) {
        blocked.add(path);
        continue;
      }
      // 用户改名/删除后集合已经变化：记在路径上的旧冲突自然解除。
      delete file.pendingConflict;
      // 冲突时新建的空占位不是真实基线；留着会让远端现存文件被误判成“本地删了”。
      if (file.localHash === null && file.remoteHash === null && !local.has(path)) delete ledger.files[path];
      continue;
    }
    // 本机那份读不出来：不知道它现在是哪一版，冲突原样挂着。
    if (unreadable.has(path)) {
      blocked.add(path);
      continue;
    }
    const sides = { local: local.get(path)?.hash ?? null, remote: remote.get(path)?.hash ?? null };
    const verdict = recheckConflict(file, sides);
    if (verdict === "pending") {
      blocked.add(path);
      continue;
    }
    delete file.pendingConflict;
    if (verdict === "identical") alignBaseline(ledger, path, { localHash: sides.local!, remote: remote.get(path)! }, now);
  }

  /*
   * 删除保护挂着的那些（`deletionGuard.ts`）：两边都看全了的一轮才执行「恢复」；
   * 远端已删、本机这会儿也没了的，两边一致，去掉就行，不算一次新的删除。
   */
  let restoring: string[] = [];
  const confirmedDeletes = new Set((ledger.pendingDeletions ?? []).filter((item) => item.decision === "delete").map((item) => item.path));
  if (!scanIncomplete && !truncated) {
    restoring = applyRestores(ledger);
    for (const path of pendingPullPaths(ledger)) {
      if (!local.has(path) && !unreadable.has(path) && !remote.has(path) && !ignored(path)) delete ledger.files[path];
    }
  }

  /* ------------------------------------------------------------ 三方比对 */

  const baseline: BaselineLike = { files: Object.fromEntries(Object.entries(ledger.files).filter(([path]) => !ignored(path))) };
  const pushPlan = planPush(baseline, localFiles);
  const pullPlan = applyTruncationGuard(
    planPull(baseline, { truncated, entries: [...remote].map(([path, entry]) => ({ path, hash: entry.hash })) }, localFiles, {
      /*
       * ★ 拉取范围 = 推送范围（同步范围内的一切；忽略路径在上面已经滤掉）。
       * 默认的 `isMaterializable` 是 GitHub 通道的规矩，放在这里会让「推得上去、拉不下来、
       * 也进不了账本」的文件（.py / Dockerfile …）每一轮都撞一次 409 报假冲突。见 `planPull` 的说明。
       */
      pullable: () => true,
    }),
    truncated,
  );
  /*
   * 本机读不出来的文件，远端那边的变化先放着：不知道本机这份改没改过，写下去可能盖掉它。
   * 但要记得没做完，游标不前进。
   */
  const pullIncomplete = [
    ...pullPlan.download.map((item) => item.path),
    ...pullPlan.conflicts.map((item) => item.path),
    ...pullPlan.removeLocal,
    ...pullPlan.suspendedDeletes,
  ].some((path) => unreadable.has(path));
  // 碰撞组整组摘掉：同一组可能同时出现在推送、删除、下载和 `inSync` 里。
  const untouchable = (path: string): boolean => caseFoldPaths.has(path) || unreadable.has(path);

  /*
   * ★ 远端变了、但本地已经是同一份 ⇒ 只把账本对齐，不下载、也不推。
   * 上一轮在记账之前失败（比如大文件超时）时，已经写下去的那些文件靠这一条免于整批重拉。
   */
  const settled = new Set<string>();
  for (const { path } of pullPlan.inSync ?? []) {
    const file = local.get(path);
    const entry = remote.get(path);
    if (file === undefined || entry === undefined || caseFoldPaths.has(path)) continue;
    alignBaseline(ledger, path, { localHash: file.hash, remote: entry }, now);
    settled.add(path);
  }
  const download = pullPlan.download
    .filter((item) => !untouchable(item.path))
    .map((item): PlannedPull => {
      const size = remote.get(item.path)?.size;
      return { ...item, ...(size === undefined ? {} : { size }) };
    });
  const freshFromRemote = new Set(download.map((item) => item.path).filter((path) => ledger.files[path] === undefined));
  const totalKnown = Object.values(ledger.files).filter((file) => file.imported).length;

  /* ---------------------------------------------------------------- 冲突 */

  const sidesOf = (path: string, kind: ConflictKind): EngineConflict => ({
    path,
    kind,
    localId: local.get(path)?.hash ?? null,
    remoteId: remote.get(path)?.hash ?? null,
  });
  // 碰撞组的每一条都单独进清单：用户能同时看到两个需要处理的名字。
  const collisions = [...caseFoldPaths].sort().map((path) => sidesOf(path, "case-fold-collision"));
  const conflicts: EngineConflict[] = [];
  const compare: EngineConflict[] = [];
  for (const item of pullPlan.conflicts) {
    if (untouchable(item.path)) continue;
    const conflict = sidesOf(item.path, item.reason);
    // 只有两边都还在时才谈得上「只差格式」；同一对版本比过一次就不再取。
    const checked = blocked.has(item.path) && ledger.files[item.path]?.pendingConflict?.formatChecked === true;
    if (item.reason === "both-modified" && !checked) {
      compare.push(conflict);
      continue;
    }
    conflicts.push(conflict);
  }
  for (const conflict of [...collisions, ...conflicts]) {
    markConflict(ledger, conflict, now, { formatChecked: ledger.files[conflict.path]?.pendingConflict?.formatChecked === true });
    logs.push({ kind: "conflict", detail: { path: conflict.path, reason: conflict.kind } });
  }
  const conflicted = new Set([...caseFoldPaths, ...conflicts.map((item) => item.path), ...compare.map((item) => item.path)]);
  const stillPending: EngineConflict[] = [];
  for (const path of blocked) {
    const pending = ledger.files[path]?.pendingConflict;
    if (conflicted.has(path) || pending === undefined) continue;
    stillPending.push({ path, kind: pending.kind, localId: local.get(path)?.hash ?? pending.localId, remoteId: remote.get(path)?.hash ?? pending.remoteId });
    logs.push({ kind: "conflict", detail: { path, reason: pending.kind, pending: true } });
  }

  /* -------------------------------------------------------- 推送、远端删除 */

  /*
   * `planPush` 只看「本地变了没」，「两边都改」的那些也在里面；正确处置是**列出、不推**（§6.2），
   * 所以要减掉冲突路径 —— 否则会把用户还没裁决的本地版本**直接覆盖到远端**。
   */
  const pushable = (path: string): boolean => !conflicted.has(path) && !settled.has(path) && !blocked.has(path) && !ignored(path);
  // 没扫全时说不准旧名是不是真的没了：改名留到下一轮。
  const added = pushPlan.added.filter((file) => pushable(file.path) && !(scanIncomplete && localRenames.has(file.path)));
  const modified = pushPlan.modified.filter((file) => pushable(file.path));
  const push = [...added, ...modified].map((file): PlannedPush => {
    const renamedFrom = localRenames.get(file.path);
    return renamedFrom === undefined ? { file } : { file, renamedFrom };
  });

  // 旧名由推送新名那一步删，不占删除保护的额度；读不出来 ≠ 删了。
  const renamedAway = new Set(scanIncomplete ? [] : localRenames.values());
  const deleted = pushPlan.deleted.filter((path) => !conflicted.has(path) && !blocked.has(path) && !unreadable.has(path) && !renamedAway.has(path));

  /*
   * ★★ **推送侧的删除闸门**（H3）：「本地扫描里没有 ⇒ 推墓碑」最容易把一次误判放大成「所有设备一起删文件」。
   * 1. 本地没扫全 ⇒ 一条都不删（挂起，等下一轮扫全再说）；
   * 2. 一次要删的条数超过阈值 ⇒ 整批不删，记进账本请用户确认（`deletionGuard.ts`）。
   */
  let deleteRemote = deleted;
  let heldPushDeletes: string[] = [];
  let heldMessage: string | null = null;
  if (deleted.length > 0 && scanIncomplete) {
    deleteRemote = [];
    logs.push({ kind: "guard", detail: { suspendedPushDeletes: deleted.length, scanIncomplete: true } });
  } else if (deleted.length > 0) {
    const verdict = guardDeletions({
      side: "push",
      paths: deleted,
      ledger,
      local: localFiles,
      fresh: new Set(added.map((file) => file.path)),
      confirmed: confirmedDeletes,
      totalKnown,
    });
    deleteRemote = verdict.run;
    heldPushDeletes = verdict.held;
    heldMessage = verdict.message;
    if (verdict.held.length > 0) logs.push({ kind: "guard", detail: { blockedDeletes: verdict.held.length, totalKnown, side: "push" } });
  }

  return {
    step: "run",
    ledger,
    local,
    unreadable,
    scanIncomplete,
    truncated,
    collisions,
    conflicts,
    compare,
    stillPending,
    push,
    deleteRemote,
    download,
    deleteLocal: pullPlan.removeLocal.filter((path) => !untouchable(path)),
    suspendedPushDeletes: scanIncomplete ? deleted : [],
    suspendedDeletes: pullPlan.suspendedDeletes.filter((path) => !untouchable(path)),
    heldPushDeletes,
    heldMessage,
    pullIncomplete,
    confirmedDeletes,
    restoring,
    freshFromRemote,
    totalKnown,
    spellOnDisk: diskSpeller(onDisk),
    logs,
  };
}
