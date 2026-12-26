/**
 * 单条失败：某一个文件这一轮没同步成，其余照常。
 *
 * 不是吞错：每一条都带着路径、卡在哪一步、原因，一路送到「设置 → 同步」的清单里；
 * 下一轮还会再试，好了就自动从清单里消失。
 *
 * 影响所有文件的失败（要重新登录、断网、服务端 5xx、笔记本不存在、账本写不进去）不在这里，
 * 它们仍然终止整轮：继续跑只会让每一个文件都撞上同一堵墙。
 */

import { SyncProviderError } from "./provider-types";

export type ItemFailureStage =
  /** 本机这个文件读不出来（没有权限、名字里有反斜杠……）。 */
  | "read"
  /** 没传上去（服务端不接受这个名字、只读成员……）。 */
  | "push"
  /** 没写进本机（没有写权限、解不开……）。 */
  | "pull"
  /** 云端已删，本机没删掉。 */
  | "delete-local"
  /** 本机已删，云端没删掉。 */
  | "delete-remote";

export interface ItemFailure {
  path: string;
  stage: ItemFailureStage;
  /** 原话（系统或服务端给的）。 */
  message: string;
  /** 什么都不改、过一会儿再试有没有可能好（本机文件被占用、暂时没权限）。 */
  retryable: boolean;
  /** `push`：没传上去的是哪一版。 */
  hash?: string;
}

/** 必须终止整轮的本机错误（例如账本写不进去）；不包这一层会被当成单条失败。 */
export class SyncRoundError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "SyncRoundError";
  }
}

/** 远端这一条解不开：再试也没用，要等那边重新上传。 */
export class UndecryptableError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "UndecryptableError";
  }
}

/** 处理某一个文件时抛出的错误，是不是只关这一个文件的事。 */
export function isItemError(error: unknown): boolean {
  if (error instanceof SyncRoundError) return false;
  if (error instanceof SyncProviderError) return error.code === "forbidden" || error.code === "rejected" || error.code === "quota";
  // 读写本机文件、解密出的错。
  return true;
}

export function itemFailure(path: string, stage: ItemFailureStage, error: unknown, hash?: string): ItemFailure {
  return {
    path,
    stage,
    message: error instanceof Error ? error.message : String(error),
    retryable: !(error instanceof SyncProviderError || error instanceof UndecryptableError),
    ...(hash === undefined ? {} : { hash }),
  };
}

/** 清单里那一步怎么说。 */
export const ITEM_FAILURE_LABEL: Record<ItemFailureStage, string> = {
  read: "读不出来",
  push: "没有上传",
  pull: "没有写进本机",
  "delete-local": "本机没有删掉",
  "delete-remote": "云端没有删掉",
};
