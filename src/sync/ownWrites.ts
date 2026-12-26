/**
 * 认出「远端前进了，但那几次写入全是本机自己推的」。
 *
 * ## 为什么要认
 *
 * 推送成功后，服务端照样会发一个 `change` 事件 —— 它不知道、也不该知道是谁写的。
 * 收到就同步的话，每保存一次都要跑两轮：第二轮把整个笔记本再扫一遍，什么都不会发现。
 *
 * ## 怎么认，才不会把别人的改动一起忽略掉
 *
 * 检查点是本轮**开始时**的游标 S，本轮之后本机又写成功了 W 次。只看「远端游标变新了」
 * 分不清那是谁写的；但如果 S 到事件里的游标之间一共就 W 次写入，那它们必然全是自己的。
 * 多一次，就说明中间夹着别人的改动，照常同步。
 *
 * W 只能少数、不能多数：少数了顶多多跑一轮，多数了会把别人的一次写入当成自己的。
 * 所以只有明确成功的才计入；取游标时正好有写入在途，说不清它算在前面还是后面，就整轮不认。
 *
 * 认出来之后也**不把游标往前挪**：下一轮从 S 问起，自己的那几条会再看见一次、自然空转。
 * 所以即使这里判断错了，最坏也只是晚一轮收到，不会永远漏掉。
 */

import type { SyncProvider } from "./provider-types";

export interface OwnWriteTracker {
  /** 包了一层计数的 provider。这个会话对远端的**所有**写入都要走它。 */
  readonly provider: SyncProvider;
  /**
   * 从已保存的检查点 `saved` 到远端游标 `remote`，是不是没有别人的写入。
   * `false` 也包括「说不准」。
   */
  covers(saved: string, remote: string): boolean;
  /** 远端游标 `remote` 是不是比已保存的 `saved` 还早。算不出来当作不是。 */
  behind(saved: string, remote: string): boolean;
}

export function trackOwnWrites(target: SyncProvider): OwnWriteTracker {
  /** 最近一次取到的游标，和从那以后本机写成功的次数（`null` = 说不清）。 */
  let origin: { cursor: string; writes: number | null } | null = null;
  let writesInFlight = 0;
  /** 每有一次写入开始或结束就加一，用来发现「取游标的同时有写入」。 */
  let activity = 0;

  const acquire = async <T extends { cursor: string | null }>(call: () => Promise<T>): Promise<T> => {
    const before = activity;
    const busy = writesInFlight > 0;
    const result = await call();
    origin = result.cursor === null ? null : { cursor: result.cursor, writes: busy || activity !== before ? null : 0 };
    return result;
  };

  // 冲突、「早就没了」、被拒都没有写进去；抛错的也不计（写没写进去不知道，按没写算）。
  const written = (result: object): boolean => !("conflict" in result) && !("gone" in result) && !("error" in result);

  const write = async <T extends object>(call: () => Promise<T>): Promise<T> => {
    writesInFlight += 1;
    activity += 1;
    try {
      const result = await call();
      const count = (Array.isArray(result) ? result : [result]).filter(written).length;
      if (origin !== null && origin.writes !== null) origin.writes += count;
      return result;
    } finally {
      writesInFlight -= 1;
      activity += 1;
    }
  };

  const overrides: Partial<SyncProvider> = {
    changes: (options) => acquire(() => target.changes(options)),
    // 翻页列树只有第一页的游标是检查点（见 `fetchWholeTree`）。
    tree: (options) => (options?.startKey === undefined ? acquire(() => target.tree(options)) : target.tree(options)),
    put: (input) => write(() => target.put(input)),
    // 一批里写成几条就算几次。
    ...(target.putMany === undefined ? {} : { putMany: (inputs) => write(() => target.putMany!(inputs)) }),
    delete: (input) => write(() => target.delete(input)),
  };
  const provider = new Proxy(target, {
    get(object, key) {
      if (Object.hasOwn(overrides, key)) return overrides[key as keyof SyncProvider];
      const value: unknown = Reflect.get(object, key, object);
      // 方法里的 `this` 仍然是原对象。
      return typeof value === "function" ? value.bind(object) : value;
    },
  });

  return {
    provider,
    covers(saved, remote) {
      if (saved === remote) return true;
      if (origin === null || origin.cursor !== saved || origin.writes === null) return false;
      const between = target.writesBetween?.(saved, remote) ?? null;
      // 小于 W 时是推到一半的事件：剩下那几次写入一定还会再来一个事件，到那时再判。
      return between !== null && between >= 0 && between <= origin.writes;
    },
    behind(saved, remote) {
      return (target.writesBetween?.(saved, remote) ?? 0) < 0;
    },
  };
}
