/** 测试用：假的 Web Locks 和 BroadcastChannel。同一个进程里的几个「标签页」共用一份，就像同一个浏览器。 */
import type { BroadcastChannelLike, LockManagerLike } from "./tabLock";

/**
 * 一个行为与浏览器一致的最小 LockManager：排他、先来先得、`ifAvailable` 拿不到给 null、
 * 排队中 `signal` 中止 ⇒ reject。所有「标签页」共用这一个实例，就像同一个浏览器。
 */
export function fakeLocks(): LockManagerLike & { holders(name: string): number } {
  const held = new Set<string>();
  const queues = new Map<string, (() => void)[]>();
  const grant = (name: string, callback: (lock: unknown) => Promise<void> | void): Promise<void> => {
    held.add(name);
    return Promise.resolve(callback({ name })).finally(() => {
      held.delete(name);
      const next = queues.get(name)?.shift();
      if (next) next();
    });
  };
  return {
    holders: (name) => (held.has(name) ? 1 : 0),
    request(name, options, callback) {
      if (!held.has(name)) return grant(name, callback);
      if (options.ifAvailable) return Promise.resolve(callback(null));
      return new Promise<void>((resolve, reject) => {
        const entry = () => {
          grant(name, callback).then(resolve, reject);
        };
        const queue = queues.get(name) ?? [];
        queue.push(entry);
        queues.set(name, queue);
        options.signal?.addEventListener("abort", () => {
          const list = queues.get(name) ?? [];
          const index = list.indexOf(entry);
          if (index >= 0) list.splice(index, 1);
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    },
  };
}

/** 同名频道之间互相投递（不投给自己），与 BroadcastChannel 一致。 */
export function fakeChannels(): (name: string) => BroadcastChannelLike {
  const all = new Set<BroadcastChannelLike & { name: string }>();
  return (name) => {
    const channel: BroadcastChannelLike & { name: string } = {
      name,
      onmessage: null,
      postMessage(message) {
        for (const other of all) {
          if (other !== channel && other.name === name) queueMicrotask(() => other.onmessage?.({ data: message }));
        }
      },
      close() {
        all.delete(channel);
      },
    };
    all.add(channel);
    return channel;
  };
}
