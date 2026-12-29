/** 同步设置页顶部的「因为根目录 .gitignore 停着」：读不出来 / 解析失败。改好之后会自己接上（`appSync.ts`）。 */

import { useState, type ReactNode } from "react";
import { manualSync, type SyncUiState } from "../../sync/appSync";
import { Icon } from "../Icons";

export function describeGitignorePause(reason: SyncUiState["reason"]): string | null {
  if (reason === "gitignore-unreadable") return "同步已暂停：读不出 .gitignore";
  if (reason === "gitignore-invalid") return "同步已暂停：.gitignore 解析失败";
  return null;
}

export function GitignoreHero({ ui }: { ui: SyncUiState }): ReactNode {
  const [busy, setBusy] = useState(false);
  const retry = async () => {
    setBusy(true);
    try {
      await manualSync();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="sync-hero sync-hero--attn">
      <div className="sync-hero__icon">
        <Icon name="info" size={16} />
      </div>
      <div className="sync-hero__main">
        <div className="sync-hero__title">{describeGitignorePause(ui.reason)}</div>
        <div className="sync-hero__sub">{ui.message}</div>
      </div>
      <button type="button" className="btn btn--sm" disabled={busy} onClick={() => void retry()}>
        现在重试
      </button>
    </div>
  );
}
