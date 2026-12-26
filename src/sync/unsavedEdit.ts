/**
 * 正在打字时远端改了同一篇：保留编辑器里的内容，把两版记成一条冲突。
 *
 * ## 为什么引擎自己判不出来
 *
 * 引擎只看磁盘。用户打的字还没落盘时，它看到的是「本地没动、远端改了」，于是正常拉取、
 * 正常记账 —— 等库层要刷新界面时，磁盘和账本都已经是远端那一版了。
 *
 * ## 处置
 *
 * 把局面补成「引擎自己判出冲突」时的样子，之后的每一步（清单、对比、裁决、下一轮重判）
 * 都走现成的路：
 *
 * - 磁盘上是**本机**那一版（编辑器的内容）；
 * - 远端那一版在**云端**；
 * - 账本挂着 `pendingConflict`，而且**基线不是远端这一版** —— 否则标记一过期，
 *   下一轮就会把本机版当成普通修改推上去，静默盖掉对方（H1，红线 5）。
 *
 * 整段必须在 `runner.exclusive` 里跑：磁盘和账本是两步，中间不能有引擎来扫描。
 */

import type { UnsavedEdit, KeepOutcome } from "./mode";
import type { ConflictKind } from "./conflicts";
import type { SyncSession } from "./session";
import { keepDiscarded } from "./resolution";
import { clearPendingPush } from "./pendingPush";
import { bidForPath, noteRemote, type SyncLedgerFile } from "./state";

export interface KeepUnsavedEditOptions {
  /** 把账本写进磁盘并等它落完；写不进去要 reject。 */
  persist: () => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
}

export async function keepUnsavedEdit(
  session: Pick<SyncSession, "deps" | "ledger" | "provider">,
  edit: UnsavedEdit,
  options: KeepUnsavedEditOptions,
): Promise<KeepOutcome> {
  const { deps, ledger } = session;
  const { path } = edit;
  if (deps.isIgnored?.(path) === true) return "disk-wins";
  const sides = await edit.compare();
  if (sides === null) return "settled";

  const previous = ledger.files[path];
  // 引擎删掉本机文件时会把账本那一条一起去掉；账本还在 ⇒ 是本机别的程序删的，不是远端。
  if (sides.disk === null && previous !== undefined) return "disk-wins";

  const localId = await deps.hashOf(new TextEncoder().encode(sides.content));
  const other = sides.disk === null
    ? { kind: "deleted-remotely-modified-locally" as const, remoteId: null, base: null }
    : await locateOtherVersion(session, path, previous, options);

  const entry: SyncLedgerFile = {
    // 没有可信的共同祖先时用空基线：下一轮仍会判成「两边都改了」，不会放行推送。
    ...(other.base ?? { localHash: null, remoteHash: null, rev: null }),
    bid: previous?.bid ?? bidForPath(ledger, path),
    imported: true,
    syncedAt: previous?.syncedAt ?? 0,
    pendingConflict: { kind: other.kind, localId, remoteId: other.remoteId, at: (options.now ?? Date.now)() },
  };
  ledger.files[path] = entry;
  clearPendingPush(ledger, path); // 与引擎判出冲突时同一处理：依据变了，之前没确认的推送作废
  /*
   * 账本先落盘，再改磁盘上的笔记。反过来的话，中间退出会留下「本机版 + 远端版当基线」，
   * 下次打开就把它静默推上去了。这个顺序下中间退出只是两边相同，下一轮自己撤掉标记。
   */
  const undo = (): void => {
    if (previous === undefined) delete ledger.files[path];
    else ledger.files[path] = previous;
  };
  await options.persist().catch((error: unknown) => {
    undo();
    throw error;
  });
  let written = false;
  try {
    written = await edit.write(sides.content);
  } finally {
    if (!written) {
      undo();
      await options.persist();
    }
  }
  if (!written) return "settled";
  options.log?.(`[sync] conflict ${JSON.stringify({ path, reason: other.kind, unsaved: true })}`);
  return "kept";
}

interface OtherVersion {
  kind: ConflictKind;
  remoteId: string | null;
  /** 两版的共同祖先；`null` = 不知道。 */
  base: Pick<SyncLedgerFile, "localHash" | "remoteHash" | "rev"> | null;
}

/**
 * 磁盘上那一版（马上要被编辑器的内容盖掉）在云端的哪里。
 *
 * 它不一定来自远端：另一个标签页、别的编辑器刚写的，云端还没有。那就先替它推上去 ——
 * 冲突面板对比的是「磁盘 vs 云端」，不推的话用户看到的「对方版本」会是一份更旧的。
 */
async function locateOtherVersion(
  session: Pick<SyncSession, "deps" | "ledger" | "provider">,
  path: string,
  previous: SyncLedgerFile | undefined,
  options: KeepUnsavedEditOptions,
): Promise<OtherVersion> {
  const { deps, provider } = session;
  const diskBytes = await (deps.readLocalPlain ?? deps.readLocal)(path);
  const base = previous === undefined
    ? null
    : { localHash: previous.localHash, remoteHash: previous.remoteHash, rev: previous.rev };
  if (previous?.pendingConflict !== undefined) {
    // 已经有一条冲突没裁决：远端那一边不变，磁盘上这一份是第三个版本，只能进历史。
    await keepDiscarded(session, path, diskBytes);
    return { kind: previous.pendingConflict.kind, remoteId: previous.pendingConflict.remoteId, base };
  }
  const diskId = await deps.hashOf(diskBytes);
  // 刚拉下来的那一版：云端就有，账本已经拿它当基线了，所以共同祖先不能再用账本的。
  if (previous !== undefined && previous.localHash === diskId) {
    return { kind: "both-modified", remoteId: previous.remoteHash, base: null };
  }
  try {
    const result = await provider.put({
      did: deps.didOf(path),
      bytes: await deps.readLocal(path),
      hash: diskId,
      baseHash: previous?.remoteHash ?? null,
    });
    // 基线不动，远端视图要跟上：下一轮靠它认出远端就是这里记下的那一版。
    noteRemote(session.ledger, path, "conflict" in result ? result.conflict.current : result);
    if (!("conflict" in result)) return { kind: "both-modified", remoteId: result.hash, base };
    const current = result.conflict.current;
    if (current?.hash !== diskId) await keepDiscarded(session, path, diskBytes);
    return current === null
      ? { kind: "deleted-remotely-modified-locally", remoteId: null, base }
      : { kind: "both-modified", remoteId: current.hash, base };
  } catch (error) {
    // 推不上去（断网、超限）：这一份改存历史，编辑器的内容照样要先落盘。
    options.log?.(`[sync] 「${path}」磁盘上的那一版没能上传，已存进历史：${error instanceof Error ? error.message : String(error)}`);
    await keepDiscarded(session, path, diskBytes);
    return { kind: "both-modified", remoteId: previous?.remoteHash ?? null, base };
  }
}
