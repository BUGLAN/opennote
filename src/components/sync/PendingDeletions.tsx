/**
 * 删除保护拦下的删除（`sync/deletionGuard.ts`）：看清是哪些，再选「确认删除」或「恢复这些文件」。
 * 两个方向各一块 —— 「在哪边删的」决定了点下去会动哪一边，不能混在一起。
 */
import { type ReactNode, useState } from "react";
import { notify } from "../../lib/toast";
import { useStore } from "../../lib/store";
import { resolvePendingDeletions, syncUiStore } from "../../sync/appSync";
import type { DeletionDecision, DeletionSide } from "../../sync/state";
import { Icon } from "../Icons";

const SIDES: { side: DeletionSide; where: string }[] = [
  { side: "push", where: "这台设备删掉了，云端还在" },
  { side: "pull", where: "云端删掉了，这台设备还在" },
];

export function PendingDeletions(): ReactNode {
  const pending = useStore(syncUiStore).pendingDeletions ?? [];
  const [busy, setBusy] = useState(false);

  const decide = async (side: DeletionSide, paths: string[], decision: DeletionDecision): Promise<void> => {
    setBusy(true);
    try {
      await resolvePendingDeletions(side, paths, decision);
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), { kind: "danger" });
    } finally {
      setBusy(false);
    }
  };

  return SIDES.map(({ side, where }) => {
    const paths = pending.filter((item) => item.side === side).map((item) => item.path);
    if (paths.length === 0) return null;
    return (
      <div key={side} className="sync-hero sync-hero--attn">
        <div className="sync-hero__icon">
          <Icon name="trash" size={16} />
        </div>
        <div className="sync-hero__main">
          <div className="sync-hero__title">{paths.length} 篇删除待确认</div>
          <details className="sync-hero__sub">
            <summary>{where}</summary>
            <ul className="sync-pending-deletes__list">
              {paths.map((path) => (
                <li key={path} title={path}>
                  {path}
                </li>
              ))}
            </ul>
          </details>
          <div className="sync-row-actions">
            <button type="button" className="btn btn--sm btn--danger" disabled={busy} onClick={() => void decide(side, paths, "delete")}>
              确认删除
            </button>
            <button type="button" className="btn btn--sm" disabled={busy} onClick={() => void decide(side, paths, "restore")}>
              恢复这些文件
            </button>
          </div>
        </div>
      </div>
    );
  });
}
