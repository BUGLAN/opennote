/**
 * 「仅格式不同」：换行符 / BOM / 末尾空行。这种不算冲突，在账本里配成一对就行。
 */

import type { ProviderReadResult, SyncProvider } from "./provider-types";
import type { SyncEngineDeps } from "./roundTypes";
import { decodeText, isSameUpToFormatting } from "./textDiff";

/** 比的结论。`checked: false` = 有一边没取到，这次说不准，下一轮再比。 */
export type FormatVerdict = { same: true; remote: ProviderReadResult } | { same: false; checked: boolean };

/**
 * 本地与远端这一条是不是**只差格式**（换行符 / BOM / 末尾空行）。是就带回远端那一版。
 *
 * 读不到、不是文本、解不开都算「不是」—— 拿不准就交给人裁决，绝不往「已同步」那边猜。
 * 推送撞 409 与拉取判出冲突两处共用这一份。
 */
export async function compareFormatting(provider: SyncProvider, deps: SyncEngineDeps, path: string): Promise<FormatVerdict> {
  /*
   * ★ 两边都要**先变明文**再比（M8）：E2EE 下 `readLocal` 给的是密文、`provider.read`
   * 给的也是密文 —— 直接 `decodeText` 必然失败，这条判定在 E2EE 下等于不存在。
   */
  const readPlain = deps.readLocalPlain ?? deps.readLocal;
  const did = deps.didOf(path);
  const [localBytes, remote] = await Promise.all([
    readPlain(path).catch(() => null),
    provider.read(did).catch(() => null),
  ]);
  if (localBytes === null || remote === null) return { same: false, checked: false };
  let remotePlain: Uint8Array;
  try {
    remotePlain = deps.decodeRemote === undefined ? remote.bytes : deps.decodeRemote(did, remote.bytes);
  } catch {
    return { same: false, checked: true };
  }
  const left = decodeText(localBytes);
  const right = decodeText(remotePlain);
  if (left === null || right === null || !isSameUpToFormatting(left, right)) return { same: false, checked: true };
  return { same: true, remote };
}
