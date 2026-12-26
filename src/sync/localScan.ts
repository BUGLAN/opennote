/** 扫一遍本机：有哪些文件、各是哪一版、哪些读不出来。 */

import { toLedgerPaths } from "./caseRename";
import { planPush, type BaselineLike } from "./diff";
import type { ItemFailure } from "./itemFailures";
import type { EngineLocalFile, SyncEngineDeps } from "./roundTypes";
import type { SyncLedger } from "./state";

export interface LocalScan {
  files: EngineLocalFile[];
  unreadable: { path: string; message: string }[];
  /** 在盘上、但读不出来的文件：不推也不拉，更不能当成「删了」。 */
  failed: ItemFailure[];
}

/** 扫描一次本地工作区；忽略过滤与 `listLocal` 的契约一致。 */
export async function scanLocal(deps: SyncEngineDeps): Promise<LocalScan> {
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
export function nameLocal(ledger: SyncLedger, scan: LocalScan): { localFiles: EngineLocalFile[]; unreadableFiles: Set<string> } {
  const named = toLedgerPaths<{ path: string }>(ledger, [...scan.files, ...scan.failed]);
  return {
    localFiles: scan.files.map((file, index) => ({ ...file, path: named[index]!.path })),
    unreadableFiles: new Set(named.slice(scan.files.length).map((item) => item.path)),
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
