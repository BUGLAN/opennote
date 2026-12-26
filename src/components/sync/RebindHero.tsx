/**
 * 同步设置页顶部的「要重新接入」：云端笔记本已不存在 / 绑的是另一个账号。
 *
 * 两种情况的出路是同一个动作（在当前账号下新建并上传），而且都**不会自动发生** ——
 * 把整个笔记本传上去必须由用户点。
 */

import { useState, type ReactNode } from "react";
import { workspaceDisplayName, type WorkspaceRecord } from "../../data/workspaces";
import { askConfirm } from "../../lib/dialogs";
import { rebindWorkspace, type SyncUiState } from "../../sync/appSync";
import { Icon } from "../Icons";

export function describeRebind(ui: SyncUiState): string {
  return ui.reason === "other-account" ? "绑的是另一个同步账号" : "云端笔记本已不存在";
}

export function RebindHero({ workspace, ui }: { workspace: WorkspaceRecord; ui: SyncUiState }): ReactNode {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = workspaceDisplayName(workspace);

  const rebind = async () => {
    setBusy(true);
    setError(null);
    try {
      await rebindWorkspace(workspace, (existing) =>
        askConfirm({
          title: `和云端的「${existing.name}」合并？`,
          message: `云端已有同名笔记本${existing.cryptoMode === "user-key" ? "（端到端加密）" : "（明文）"}。两边都有但内容不同的笔记会列出来由你决定。`,
          confirmLabel: "合并",
        }),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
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
        <div className="sync-hero__title">{ui.reason === "other-account" ? `「${name}」绑的是另一个同步账号` : describeRebind(ui)}</div>
        <div className="sync-hero__sub">本机笔记都还在，同步已暂停。</div>
        {error ? <p className="sync-error">{error}</p> : null}
      </div>
      <button type="button" className="btn btn--sm" disabled={busy} onClick={() => void rebind()}>
        {busy ? "正在新建…" : ui.reason === "other-account" ? "上传到当前账号" : "重新上传为新笔记本"}
      </button>
    </div>
  );
}
