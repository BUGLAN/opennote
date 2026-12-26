/** 「设置 → 同步」里没同步成的单个文件：哪一篇、卡在哪一步、为什么。好了之后下一轮自动消失。 */
import { useState, type ReactNode } from "react";
import { ITEM_FAILURE_LABEL, type ItemFailure } from "../../sync/itemFailures";
import type { LastSyncSummary } from "../../sync/appSync";
import { Icon } from "../Icons";

type Row = Pick<ItemFailure, "path" | "stage" | "message">;

/** 平时显示几条（其余点「显示全部」）。 */
const PREVIEW = 6;

/** 清单的内容：单条失败，加上因为空间满 / 文件太大没传上去的。 */
export function syncFailureRows(last: LastSyncSummary | null): Row[] {
  if (last === null) return [];
  return [...(last.failures ?? []), ...(last.rejected ?? []).map((item) => ({ path: item.path, stage: "push" as const, message: item.message }))];
}

export function SyncFailures({ last }: { last: LastSyncSummary | null }): ReactNode {
  const [showAll, setShowAll] = useState(false);
  const rows = syncFailureRows(last);
  if (rows.length === 0) return null;
  const visible = showAll ? rows : rows.slice(0, PREVIEW);
  return (
    <>
      <p className="sync-section-h">没有同步的文件</p>
      <div className="sync-list">
        {visible.map((row) => (
          <div key={`${row.stage}-${row.path}`} className="sync-row sync-history__row is-error" title={`${row.path}\n${ITEM_FAILURE_LABEL[row.stage]}：${row.message}`}>
            <span className="sync-row__icon">
              <Icon name="info" size={14} />
            </span>
            <span className="sync-history__line">
              <span className="sync-history__name">{row.path}</span>
              <span className="sync-history__meta">
                {ITEM_FAILURE_LABEL[row.stage]} · {row.message}
              </span>
            </span>
          </div>
        ))}
      </div>
      {rows.length > PREVIEW ? (
        <div className="sync-row-actions">
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => setShowAll((value) => !value)}>
            {showAll ? "收起" : `显示全部 ${rows.length} 个`}
          </button>
        </div>
      ) : null}
    </>
  );
}
