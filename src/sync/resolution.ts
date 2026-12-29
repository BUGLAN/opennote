/**
 * 冲突裁决（L3 收尾）。
 *
 * ## 只做用户点过头的两件事
 *
 * 引擎（L2）对「两边都改」**只报不猜**；这里把用户在对话框里点的那一下变成收尾动作：
 *
 * | 动作 | 做什么 | 红线约束怎么守 |
 * | --- | --- | --- |
 * | 采用远端 | `provider.read` → 本机那份进历史 → `writeLocal` → 基线对齐远端 | 与引擎拉取同一条路径（`writeLocal` 会解密），绝不把密文写盘 |
 * | 采用远端（远端已删） | 本机那份进历史 → `removeLocal`（笔记移进回收站）→ 账本去掉这一条 | 与引擎「远端删了 → 删本地」同一形状 |
 * | 保留本地 | `provider.read` → 远端那份进历史 → `provider.put`（CAS 基准 = 刚存进历史的那一版的哈希；远端已删时用 `null` 显式重建）→ 基线对齐这次写入 | 是**用户显式选择**的覆盖（界面上写明「用我的版本覆盖远端」），不是静默默认 |
 * | 保留本地（本地已删） | 远端那份进历史、放进回收站 → `provider.delete`（同样以当前远端为 CAS 基准）→ 账本去掉这一条 | 同上：用户点的就是「按我这边，删掉远端」 |
 *
 * ## 放弃的那一份先进历史，再裁决
 *
 * 界面承诺「放弃的那一份会进「历史」」，所以四条路都先 `saveDiscarded` 再动手；**存不上就不裁决**，
 * 两边原样不动、把原因报给用户。覆盖远端时 CAS 基准取自刚存下的那一版：远端若在这之间又变了，
 * 写入会被拒，重新读、重新存，绝不会盖掉一份没存过的内容。
 *
 * 历史面板只能从一篇还在的笔记里打开，所以裁决完两边都没有了的那两条路，还要在回收站里留一篇当入口。
 *
 * ## 两个出口都必须真的能走通
 *
 * 引擎遇到冲突会在账本记下 `pendingConflict`，并**挡住**这条路径的推/删（H1）。
 * 所以这里任何一个出口「如实失败」都等于把这条路径永久卡死 —— 再同步多少轮也解不开。
 * 删除类冲突（一边已经没有这一条）因此不是报错，而是按用户选的那一边**执行删除**。
 * 成功之后 `pendingConflict` 一定被清掉（整条重写或整条去掉）。
 *
 * 裁决之后**必须再同步一轮**（调用方负责）：这一轮把另一端也带到收敛状态，
 * 并把墓碑/检查点补齐 —— 这两个函数自己不做「同步」，它们只改本地这一侧的事实。
 */

import type { TrashedDiscard } from "../data/trash";
import type { SyncSession } from "./session";
import { alignBaseline, dropBaseline } from "./state";
import { decodeText, isSameUpToFormatting } from "./textDiff";

export interface ResolutionOutcome {
  path: string;
  ok: boolean;
  /** 失败时的可读原因（对话框直接显示）。 */
  error?: string;
  /** 被删的那一篇在回收站里的路径（调用方据此刷新界面）。 */
  trashPath?: string;
}

/** 折叠碰撞没有“哪一边赢”的答案：两条路径在同一块磁盘上是同一个文件。 */
function caseFoldCollisionError(session: SyncSession, path: string): ResolutionOutcome | null {
  if (session.ledger.files[path]?.pendingConflict?.kind !== "case-fold-collision") return null;
  return { path, ok: false, error: "文件名大小写折叠后重复，不能自动覆盖；请先改名，再重新同步。" };
}

/** 裁决前把放弃的那一份存进历史。存不上就抛 —— 调用方不得继续裁决。空内容没有可保留的，跳过。 */
export async function keepDiscarded(session: Pick<SyncSession, "deps">, path: string, plain: Uint8Array): Promise<void> {
  if (plain.length === 0) return;
  if (session.deps.saveDiscarded === undefined) throw new Error("这个笔记本没有接上历史，放弃的那一份存不下来，没有裁决。");
  try {
    await session.deps.saveDiscarded(path, plain);
  } catch (error) {
    throw new Error(`放弃的那一份没能存进历史，没有裁决：${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** 磁盘上的那一份（明文）；文件确实不在时为 `null`。在却读不出来就抛，不能当成「没有」。 */
async function readLocalVersion(session: SyncSession, path: string): Promise<Uint8Array | null> {
  try {
    return await (session.deps.readLocalPlain ?? session.deps.readLocal)(path);
  } catch (error) {
    const scan = session.deps.listLocalDetailed
      ? await session.deps.listLocalDetailed()
      : { files: await session.deps.listLocal(), unreadable: [] };
    const listed = scan.files.some((file) => file.path === path);
    const hidden = scan.unreadable.some((dir) => dir.path === "" || path.startsWith(`${dir.path}/`));
    if (listed || hidden) throw error;
    return null;
  }
}

/** 读出远端当前那一份（明文）并存进历史；远端没有 = `null`。`hash` 给随后的覆盖 / 删除当 CAS 基准。 */
async function keepRemoteVersion(session: SyncSession, path: string, did: string): Promise<{ hash: string; plain: Uint8Array } | null> {
  const remote = await session.provider.read(did);
  if (remote === null) return null;
  const plain = session.deps.decodeRemote === undefined ? remote.bytes : session.deps.decodeRemote(did, remote.bytes);
  await keepDiscarded(session, path, plain);
  return { hash: remote.hash, plain };
}

/** 本机没有这一篇了：放弃的远端那一版在回收站里占一篇。放不进去就抛，调用方不得继续裁决。 */
async function trashRemoteVersion(session: SyncSession, path: string, plain: Uint8Array, previous: TrashedDiscard | null): Promise<TrashedDiscard | null> {
  if (session.deps.trashDiscarded === undefined) throw new Error("这个笔记本没有接上回收站，放弃的那一份没有入口，没有裁决。");
  try {
    return await session.deps.trashDiscarded(path, plain, previous);
  } catch (error) {
    throw new Error(`放弃的那一份没能放进回收站，没有裁决：${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** 冲突两边的可读版本（界面画 diff 用）。 */
export interface ConflictPreview {
  path: string;
  /** 本机那一份；不是合法文本（图片等）就是 `null`。 */
  local: string | null;
  /** 远端那一份（已是**明文**：E2EE 下由 `deps.decodeRemote` 解密）。 */
  remote: string | null;
  /** 两边是否仅格式不同（BOM / 换行符 / 末尾空行）。 */
  formattingOnly: boolean;
}

/**
 * 读出一份冲突的**两边正文**。只读，不改任何状态。
 *
 * 为什么要单独一个函数：`resolveConflict*` 是「写」的另一半，而界面在用户**还没决定**
 * 之前需要先看见两份内容。把「读」与「写」混在一起，就会出现「点一下对比顺手覆盖了」这种事故。
 */
export async function previewConflict(session: SyncSession, path: string): Promise<ConflictPreview> {
  const did = session.deps.didOf(path);
  /*
   * ★ 两边都取**明文**（M8）：E2EE 下 `readLocal` 是密文、`provider.read` 也是密文，
   * 直接解码必然失败 ⇒ 预览两边都空，界面还会误导成「本机这一份读不出来（可能已被删）」。
   */
  const readPlain = session.deps.readLocalPlain ?? session.deps.readLocal;
  const [localBytes, remote] = await Promise.all([
    readPlain(path).catch(() => null),
    session.provider.read(did).catch(() => null),
  ]);
  const local = localBytes === null ? null : decodeText(localBytes);
  const remoteText = remote === null
    ? null
    : decodeText(session.deps.decodeRemote === undefined ? remote.bytes : session.deps.decodeRemote(did, remote.bytes));
  return {
    path,
    local,
    remote: remoteText,
    // 只有两边都是合法文本才谈得上「仅格式不同」。
    formattingOnly: local !== null && remoteText !== null && isSameUpToFormatting(local, remoteText),
  };
}
function changedMeanwhile(path: string): ResolutionOutcome {
  return { path, ok: false, error: "这一篇刚刚又保存过，没有覆盖。请重新对比后再选。" };
}

/** 「采用远端」：远端那一份覆盖本地，基线对齐远端（与引擎拉取同一形状）。 */
export async function resolveConflictWithRemote(session: SyncSession, path: string): Promise<ResolutionOutcome> {
  const blocked = caseFoldCollisionError(session, path);
  if (blocked !== null) return blocked;
  const did = session.deps.didOf(path);
  // 先记下本机这一份，再去取远端：取的途中用户又保存了的话，下面写盘 / 删盘时对不上，就不动它。
  // 存进历史的与核对用的是同一份字节，所以被盖掉的一定是存过的那一版。
  const discarded = await readLocalVersion(session, path);
  const expected = discarded === null ? null : await session.deps.hashOf(discarded);
  const remote = await session.provider.read(did);
  if (discarded !== null) await keepDiscarded(session, path, discarded);
  if (remote === null) {
    /*
     * 远端已经删了（冲突类型「远端已删 · 本地改过」）。用户选「用远端」= 接受这次删除：
     * 本地那篇移进回收站、账本去掉这一条（与引擎的拉取删除同一形状，`bid` 保留）。
     * 以前这里「如实失败」—— 而引擎因为 `pendingConflict` 挡着这条路径，
     * 「立即同步」也不会再处理它，用户就永远解不开。
     */
    const removed = await session.deps.removeLocal(path, expected, "trash");
    if (!removed.applied) return changedMeanwhile(path);
    dropBaseline(session.ledger, path);
    return { path, ok: true, ...(removed.trashPath === undefined ? {} : { trashPath: removed.trashPath }) };
  }
  // 与引擎拉取同一约定：writeLocal 负责核对本机、E2EE 解密，并返回该记的基线。
  const written = await session.deps.writeLocal(path, remote.bytes, expected);
  if (!written.applied) return changedMeanwhile(path);
  alignBaseline(session.ledger, path, { localHash: written.hash, remote }, Date.now());
  return { path, ok: true };
}

/** 「保留本地」：本地那一份以显式覆盖写上远端（CAS 基准 = 当前远端哈希）。 */
export async function resolveConflictWithLocal(session: SyncSession, path: string): Promise<ResolutionOutcome> {
  const blocked = caseFoldCollisionError(session, path);
  if (blocked !== null) return blocked;
  const scan = await session.deps.listLocalDetailed?.();
  // 读不出来不等于删了：当成「本机已删」会把云端那份也删掉。
  const unreadable = scan?.failed?.find((item) => item.path === path);
  if (unreadable !== undefined) return { path, ok: false, error: `本机这个文件读不出来：${unreadable.message}` };
  const file = (scan?.files ?? (await session.deps.listLocal())).find((item) => item.path === path);
  const did = session.deps.didOf(path);
  if (!file) return resolveDeletedLocally(session, path, did);
  const bytes = await session.deps.readLocal(path);
  /*
   * 用户点的是「用我的版本覆盖远端」，这是一个**明确的覆盖决定**，所以基准取远端**当前**值，
   * 不取账本里那个上次同步时的旧值。远端已经删了时基准是 `null` = **显式重建**一次；普通同步的
   * 推送路径绝不能这样做，否则墓碑会被静默撤销。
   */
  const put = async () => session.provider.put({ did, bytes, hash: file.hash, baseHash: (await keepRemoteVersion(session, path, did))?.hash ?? null });
  let result = await put();
  // 读完到写上去之间远端又变了：新的那一版同样要先进历史，再试一次。
  if ("conflict" in result) result = await put();
  if ("conflict" in result) {
    return { path, ok: false, error: "远端在我们读取之后又变了。请「立即同步」一次拿到最新状态再试。" };
  }
  alignBaseline(session.ledger, path, { localHash: file.hash, remote: result }, Date.now());
  return { path, ok: true };
}

/**
 * 「保留本地」而本地已经删了（冲突类型「本地已删 · 远端改过」）：用户的意思是**把远端也删掉**。
 *
 * CAS 与 `resolveConflictWithLocal` 同一套：基准取刚存进历史的那一版，撞了就重读、重存、再试一次。
 * 走 `provider.delete`（逻辑删除、留墓碑），另一端下一轮按「远端删除」收敛。
 */
async function resolveDeletedLocally(session: SyncSession, path: string, did: string): Promise<ResolutionOutcome> {
  let trashed: TrashedDiscard | null = null;
  const remove = async () => {
    const remote = await keepRemoteVersion(session, path, did);
    // 远端也已经没有了：没有东西要删。
    if (remote === null) return { gone: true } as const;
    // 先放好再删远端：反过来的话，中间断了那一版就没有入口了。
    trashed = await trashRemoteVersion(session, path, remote.plain, trashed);
    return session.provider.delete({ did, baseHash: remote.hash });
  };
  let result = await remove();
  if ("conflict" in result) result = await remove();
  if ("conflict" in result) {
    return { path, ok: false, error: "远端在我们读取之后又变了。请「立即同步」一次拿到最新状态再试。" };
  }
  // 两边都没有了（`gone` 也算：别人已经删过）⇒ 账本去掉这一条，下一轮空转。
  dropBaseline(session.ledger, path);
  const placed = trashed as TrashedDiscard | null;
  return { path, ok: true, ...(placed === null ? {} : { trashPath: placed.trashPath }) };
}
