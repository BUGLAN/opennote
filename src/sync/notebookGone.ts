/**
 * 「云端笔记本已不存在」与「笔记本绑的是另一个账号」的判定。
 *
 * ## 为什么 404 要再问一次
 *
 * `/v1/tree`、`/v1/changes`、`/v1/file` 的 404 不只一种来历：笔记本行没了、这个账号不是它的成员、
 * 行还在但它的库丢了（服务端故障）、反代把路径转错了。只有前两种该让用户「重新上传为新笔记本」，
 * 后两种照着做会凭空多出一个笔记本。`GET /v1/notebooks/:id` 只查笔记本与成员关系，由它定夺。
 */

import type { WorkspaceSyncConfig } from "../data/workspaces";
import { SyncProviderError, type SyncProvider } from "./provider-types";

/**
 * 跑一轮同步；遇到 404 就向服务端核实笔记本还在不在，确实不在了改抛 `notebook-gone`。
 * 核实本身失败（断网 / 500）时抛的是核实的错误：那是可重试的，下一轮会再问。
 */
export function withNotebookCheck<T>(provider: Pick<SyncProvider, "notebookMissing">, run: () => Promise<T>): () => Promise<T> {
  return async () => {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof SyncProviderError) || error.code !== "not-found" || !provider.notebookMissing) throw error;
      if (await provider.notebookMissing()) throw new SyncProviderError("notebook-gone", "云端笔记本已不存在", error.status, error.serverCode);
      throw error;
    }
  };
}

/**
 * 这个笔记本是不是绑在**另一个**账号上（那就既不沿用它的云端 id，也不去访问）。
 *
 * `accountRef` 为空 = 旧版本写下的配置没记账号：判断不了，交给服务端（不是成员会回 404）。
 */
export function boundToOtherAccount(config: Pick<WorkspaceSyncConfig, "accountRef">, accountId: string): boolean {
  return config.accountRef !== "" && config.accountRef !== accountId;
}
