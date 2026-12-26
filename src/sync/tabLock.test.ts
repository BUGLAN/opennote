import { afterEach, describe, expect, it, vi } from "vitest";
import type { BroadcastChannelLike, LockManagerLike } from "./tabLock";
import { fakeChannels, fakeLocks } from "./tabLockTestHarness";

/** 每个「标签页」是一份独立加载的模块，共用同一个 LockManager / 频道总线。 */
async function tab(locks: LockManagerLike | null, createChannel: ((name: string) => BroadcastChannelLike) | null) {
  vi.resetModules();
  const mod = await import("./tabLock");
  mod.setTabLockEnvForTests({ locks, createChannel });
  return mod;
}

afterEach(() => {
  vi.resetModules();
});

describe("请持锁的标签页代办", () => {
  const request = { method: "preview", path: "a.md" } as const;

  it("办好了拿到结果；办不成 reject 对方给的原因", async () => {
    const bus = fakeChannels();
    const holder = await tab(null, bus);
    const follower = await tab(null, bus);
    const seen: unknown[] = [];
    holder.answerTabs("k", async (asked) => {
      seen.push(asked);
      if (seen.length > 1) throw new Error("读不到远端那一份");
      return "结果";
    });
    const { signal } = new AbortController();
    await expect(follower.askLockHolder("k", request, signal)).resolves.toBe("结果");
    await expect(follower.askLockHolder("k", request, signal)).rejects.toThrow("读不到远端那一份");
    expect(seen).toEqual([request, request]);
  });

  it("对方还没接上（不回答）⇒ 过一会儿再问；同一件事问几次都只办一次", async () => {
    vi.useFakeTimers();
    try {
      const bus = fakeChannels();
      const holder = await tab(null, bus);
      const follower = await tab(null, bus);
      let ready = false;
      let finish: (value: string) => void = () => undefined;
      const handle = vi.fn(() => (ready ? new Promise<string>((resolve) => (finish = resolve)) : null));
      holder.answerTabs("k", handle);
      const answer = follower.askLockHolder("k", request, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(1500);
      expect(handle).toHaveBeenCalledTimes(2);
      ready = true;
      await vi.advanceTimersByTimeAsync(5000);
      expect(handle).toHaveBeenCalledTimes(3);
      finish("好了");
      await expect(answer).resolves.toBe("好了");
    } finally {
      vi.useRealTimers();
    }
  });

  it("持锁的标签页没了（调用方中止）⇒ reject AbortError，不再问", async () => {
    const bus = fakeChannels();
    const follower = await tab(null, bus);
    const abort = new AbortController();
    const answer = follower.askLockHolder("k", request, abort.signal);
    abort.abort();
    await expect(answer).rejects.toMatchObject({ name: "AbortError" });
    await expect(follower.askLockHolder("k", request, abort.signal)).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("同一笔记本只让一个标签页同步（issue #3）", () => {
  it("锁名按「存储类型 + 位置」区分笔记本", async () => {
    const a = await tab(fakeLocks(), null);
    expect(a.syncLockKey({ kind: "opfs", location: "我的笔记" })).toBe("opennote:sync:opfs:我的笔记");
    expect(a.syncLockKey({ kind: "opfs", location: "x" })).not.toBe(a.syncLockKey({ kind: "fsa", location: "x" }));
  });

  it("第一个标签页拿到锁，第二个看到 busy；不同笔记本互不影响", async () => {
    const locks = fakeLocks();
    const a = await tab(locks, null);
    const b = await tab(locks, null);

    const first = await a.tryAcquireSyncLock("k1");
    expect(first.kind).toBe("held");
    expect((await b.tryAcquireSyncLock("k1")).kind).toBe("busy");
    expect((await b.tryAcquireSyncLock("k2")).kind).toBe("held");
  });

  it("持锁的标签页关掉（释放）后，排队的那个立刻接手", async () => {
    const locks = fakeLocks();
    const a = await tab(locks, null);
    const b = await tab(locks, null);

    const first = await a.tryAcquireSyncLock("k");
    if (first.kind !== "held") throw new Error("expected held");
    const waiting = b.waitForSyncLock("k", new AbortController().signal);
    let taken = false;
    void waiting.then(() => {
      taken = true;
    });
    await Promise.resolve();
    expect(taken).toBe(false);

    first.lock.release();
    const lock = await waiting;
    expect(lock?.key).toBe("k");
    expect(locks.holders("k")).toBe(1);
    // 现在轮到第一个看到 busy。
    expect((await a.tryAcquireSyncLock("k")).kind).toBe("busy");
  });

  it("排队可以取消（切走笔记本）：取消后 resolve null，不会再拿到锁", async () => {
    const locks = fakeLocks();
    const a = await tab(locks, null);
    const b = await tab(locks, null);

    const first = await a.tryAcquireSyncLock("k");
    if (first.kind !== "held") throw new Error("expected held");
    const abort = new AbortController();
    const waiting = b.waitForSyncLock("k", abort.signal);
    abort.abort();
    await expect(waiting).resolves.toBeNull();

    first.lock.release();
    await Promise.resolve();
    expect(locks.holders("k")).toBe(0);
  });

  it("release 可以重复调用", async () => {
    const locks = fakeLocks();
    const a = await tab(locks, null);
    const first = await a.tryAcquireSyncLock("k");
    if (first.kind !== "held") throw new Error("expected held");
    first.lock.release();
    first.lock.release();
    await Promise.resolve();
    expect(locks.holders("k")).toBe(0);
  });

  it("没有 Web Locks 时退回原来的行为（unsupported，不阻塞同步）", async () => {
    const a = await tab(null, null);
    expect(a.supportsTabLocks()).toBe(false);
    expect((await a.tryAcquireSyncLock("k")).kind).toBe("unsupported");
  });

  it("Web Locks 自己抛错时也按 unsupported 处理", async () => {
    const broken: LockManagerLike = {
      request: () => Promise.reject(new DOMException("denied", "SecurityError")),
    };
    const a = await tab(broken, null);
    expect((await a.tryAcquireSyncLock("k")).kind).toBe("unsupported");
  });

  it("没拿到锁的标签页的本地改动经 BroadcastChannel 通知到持锁的那个", async () => {
    const bus = fakeChannels();
    const holder = await tab(fakeLocks(), bus);
    const follower = await tab(fakeLocks(), bus);

    const received: string[] = [];
    const off = holder.onTabMessage("opennote:sync:opfs:a", (message) => received.push(message.type));
    follower.postToTabs({ type: "local-write", key: "opennote:sync:opfs:别的笔记本" });
    follower.postToTabs({ type: "local-write", key: "opennote:sync:opfs:a" });
    await vi.waitFor(() => expect(received).toEqual(["local-write"]));

    off();
    follower.postToTabs({ type: "local-write", key: "opennote:sync:opfs:a" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(received).toHaveLength(1);
  });

  it("没有 BroadcastChannel 时通知静默失败，不抛错", async () => {
    const a = await tab(fakeLocks(), null);
    expect(a.supportsTabMessages()).toBe(false);
    expect(() => a.postToTabs({ type: "local-write", key: "k" })).not.toThrow();
    const off = a.onTabMessage("k", () => {});
    expect(() => off()).not.toThrow();
  });
});
