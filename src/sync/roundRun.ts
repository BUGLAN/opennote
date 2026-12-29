/** 执行阶段（`roundExecute.ts`、`pushItems.ts`、`pullItems.ts`）共用的一套东西。 */

import type { ItemOutcome } from "./commit";
import type { ItemFailure } from "./itemFailures";
import type { SyncProvider } from "./provider-types";
import type { RoundPlan } from "./roundPlan";
import type { SyncEngineDeps, SyncOnceInput } from "./roundTypes";
import type { SyncLedger } from "./state";

export interface RoundRun {
  provider: SyncProvider;
  deps: SyncEngineDeps;
  /** 正在用的账本。除了「没确认的推送」「没记账的拉取」（`pendingPush.ts`、`pendingPull.ts`），只能经 `record` 改。 */
  ledger: SyncLedger;
  plan: RoundPlan;
  concurrency: number;
  now: () => number;
  log: NonNullable<SyncEngineDeps["log"]>;
  /** 记下一条结果（同时进账本）。 */
  record: (outcome: ItemOutcome) => void;
  /**
   * 一个计划项**处理完了**（不管结果是通过、冲突、还是"跳过"）。
   *
   * ★ 进度条的数必须能走到 100%（L3）：计入了 total 的每一条都要在这里销掉，
   * 否则界面停在 87/100 然后整条消失。
   */
  finish: (count?: number) => void;
  /** 单条失败：记进清单、接着做别的；影响全部文件的错误原样往上抛。 */
  fail: (path: string, stage: ItemFailure["stage"], error: unknown, hash?: string) => void;
  /** 账本立刻落盘。写不进去 ⇒ 终止整轮。 */
  persist: () => Promise<void>;
  skipPush: NonNullable<SyncOnceInput["skipPush"]>;
}

/** 扫描之后本机又变了，这一条没有写盘 / 删盘：两边都留着，列为冲突。`remoteId === null` = 远端删了它。 */
export function recordChangedSinceScan(run: RoundRun, path: string, remoteId: string | null, localId: string | null): void {
  const kind = remoteId === null
    ? "deleted-remotely-modified-locally"
    : localId === null ? "deleted-locally-modified-remotely" : "both-modified";
  run.record({ type: "conflict", during: "pull", conflict: { path, kind, localId, remoteId } });
  run.log("conflict", { path, reason: kind, changedSinceScan: true });
}
