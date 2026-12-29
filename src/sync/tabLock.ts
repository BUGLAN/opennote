/**
 * 网页端「同一笔记本只让一个标签页同步」（issue #3）。
 *
 * ## 为什么要有
 *
 * 同一个浏览器里，多个标签页打开同一个笔记本时，读写的是**同一份**本地文件和同一份同步账本
 * （`.opennote/sync.json`）。各自跑同步的话：两边重复上传；账本被后写的一方覆盖成旧状态，
 * 下一轮冒出「假冲突」要用户处理。
 *
 * ## 做法
 *
 * - 用 Web Locks（`navigator.locks.request`）按「笔记本 + 存储位置」取一把**排他锁**，
 *   拿到锁的标签页才建同步会话（`appSync.attachCurrent`）。
 * - 没拿到的标签页排队等这把锁：持锁的标签页关掉（或切走这个笔记本），浏览器立刻把锁交给
 *   排在前面的那个，它随即接上同步。
 * - 没拿到锁的标签页本地写入照常（编辑、导入），只是不发起同步；它经 BroadcastChannel
 *   告诉持锁的标签页「有本地改动」，由那边核对后推送。
 * - 谁往磁盘写了什么，也经同一个频道告诉其他标签页，各自按路径刷新界面
 *   （收发在 `data/tabPeers.ts`，没开同步的笔记本也一样）。
 * - 要动账本或远端的事（记冲突、对比、裁决），没拿到锁的标签页请持锁的那个代办（`askLockHolder`）。
 *
 * ## 不适用的环境
 *
 * 桌面版（一个笔记本一个窗口，主进程管同步）与 Android（单 WebView）不走这里；
 * 浏览器没有 Web Locks 时退回原来的行为（不阻塞同步）。
 */

/** `navigator.locks` 里用到的那一小块（测试注入假实现）。 */
export interface LockManagerLike {
  request(
    name: string,
    options: { mode?: "exclusive"; ifAvailable?: boolean; signal?: AbortSignal },
    callback: (lock: unknown) => Promise<void> | void,
  ): Promise<unknown>;
}

export interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  close(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

export interface TabLockEnv {
  locks: LockManagerLike | null;
  createChannel: ((name: string) => BroadcastChannelLike) | null;
}

/** 持有中的锁：`release()` 之后浏览器把它交给下一个排队的标签页。 */
export interface HeldSyncLock {
  readonly key: string;
  release(): void;
}

function defaultEnv(): TabLockEnv {
  let locks: LockManagerLike | null = null;
  try {
    const candidate = (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks;
    if (candidate && typeof candidate.request === "function") locks = candidate;
  } catch {
    locks = null;
  }
  const Channel = (globalThis as { BroadcastChannel?: new (name: string) => BroadcastChannelLike }).BroadcastChannel;
  return { locks, createChannel: typeof Channel === "function" ? (name) => new Channel(name) : null };
}

let env: TabLockEnv | null = null;
function currentEnv(): TabLockEnv {
  env ??= defaultEnv();
  return env;
}

/** 测试用：换掉 `navigator.locks` / `BroadcastChannel`。传 null 恢复默认。 */
export function setTabLockEnvForTests(next: TabLockEnv | null): void {
  env = next;
}

/** 锁名：笔记本的存储类型 + 位置（同一份本地文件 ⇒ 同一把锁，与登记里的 id 无关）。 */
export function syncLockKey(record: { kind: string; location: string }): string {
  return `opennote:sync:${record.kind}:${record.location}`;
}

export function supportsTabLocks(): boolean {
  return currentEnv().locks !== null;
}

/**
 * 拿锁并一直持有，直到 `release()`。`ifAvailable` 时拿不到就立刻返回 null；
 * 否则排队，`signal` 中止时 reject（`AbortError`）。
 */
function hold(key: string, options: { ifAvailable?: boolean; signal?: AbortSignal }): Promise<HeldSyncLock | null> {
  const locks = currentEnv().locks;
  if (!locks) return Promise.resolve(null);
  return new Promise<HeldSyncLock | null>((resolve, reject) => {
    let settled = false;
    locks
      .request(key, { mode: "exclusive", ...options }, (lock) => {
        if (!lock) {
          settled = true;
          resolve(null);
          return;
        }
        // 回调返回的 Promise 不结束，锁就不放；`release()` 让它结束。
        return new Promise<void>((done) => {
          let released = false;
          settled = true;
          resolve({
            key,
            release: () => {
              if (released) return;
              released = true;
              done();
            },
          });
        });
      })
      .catch((error: unknown) => {
        if (!settled) reject(error);
      });
  });
}

export type TryAcquireResult = { kind: "held"; lock: HeldSyncLock } | { kind: "busy" } | { kind: "unsupported" };

/** 立即试一次：拿到 / 被别的标签页占着 / 这个环境没有 Web Locks。永不抛错。 */
export async function tryAcquireSyncLock(key: string): Promise<TryAcquireResult> {
  if (!supportsTabLocks()) return { kind: "unsupported" };
  try {
    const lock = await hold(key, { ifAvailable: true });
    return lock ? { kind: "held", lock } : { kind: "busy" };
  } catch {
    // Web Locks 自己出错（例如受限上下文）：退回原来的行为，不阻塞同步。
    return { kind: "unsupported" };
  }
}

/** 排队等锁；拿到时 resolve。`signal` 中止 ⇒ resolve null（不抛）。 */
export async function waitForSyncLock(key: string, signal: AbortSignal): Promise<HeldSyncLock | null> {
  try {
    return await hold(key, { signal });
  } catch {
    return null;
  }
}

/**
 * 占住这几个文件再执行 `run`：别的标签页对同一个文件的「核对磁盘再写」排在后面。没有 Web Locks 就直接执行。
 *
 * 不会死锁：几个文件按固定顺序拿，而且 `run` 里不会再来拿第二次（见 `writeObserver.ts` 的 `withPathExclusive`），
 * 也不等同步锁。
 */
export async function withFileLocks<T>(key: string, paths: readonly string[], run: () => Promise<T>): Promise<T> {
  const held: HeldSyncLock[] = [];
  try {
    for (const path of [...new Set(paths)].sort()) {
      // 锁本身出错（例如页面正在关闭）不能挡住保存：退回没有这把锁时的行为。
      const lock = await hold(`${key}:file:${path}`, {}).catch((error: unknown) => {
        console.warn("[opennote] 没拿到文件锁，直接保存", path, error);
        return null;
      });
      if (lock) held.push(lock);
    }
    return await run();
  } finally {
    for (const lock of held) lock.release();
  }
}

/* ------------------------------------------------- 标签页之间的消息（BroadcastChannel） */

/** 名字沿用最早只有 `local-write` 一种消息时的：更新网页版之后，还没刷新的旧标签页照样能通知过来。 */
const CHANNEL = "opennote:sync:local-writes";

/** 请持锁的标签页代办的事。 */
export type TabRequest =
  /** 编辑器里有没落盘的字、磁盘上是别的版本：记成冲突，并把这份内容写进磁盘。 */
  | { method: "keep"; path: string; content: string }
  | { method: "preview"; path: string }
  | { method: "resolve"; path: string; direction: "remote" | "local" }
  | { method: "sync" };

export type TabMessage =
  /** 没拿到锁的 → 持锁的：有本地改动，核对一下要不要推。 */
  | { type: "local-write"; key: string }
  /** 这些路径刚在磁盘上变了（本地保存，或远端落地）。`created` = 只是新建了目录。 */
  | { type: "files"; key: string; paths: string[]; created?: boolean }
  /** 持锁的 → 其他：当前待处理的冲突。 */
  | { type: "conflicts"; key: string; conflicts: { path: string; kind: string }[] }
  /** 刚排上队的 → 持锁的：把当前待处理的冲突发一份给我。 */
  | { type: "hello"; key: string }
  | { type: "ask"; key: string; id: string; request: TabRequest }
  | { type: "answer"; key: string; id: string; result?: unknown; error?: string };

let channel: BroadcastChannelLike | null = null;
const listeners = new Set<(message: TabMessage) => void>();

/** 这个环境的标签页之间能不能互相发消息。 */
export function supportsTabMessages(): boolean {
  return currentEnv().createChannel !== null;
}

function ensureChannel(): BroadcastChannelLike | null {
  if (channel) return channel;
  const create = currentEnv().createChannel;
  if (!create) return null;
  try {
    channel = create(CHANNEL);
  } catch {
    return null;
  }
  channel.onmessage = (event) => {
    const data = event.data as Partial<TabMessage> | null;
    if (!data || typeof data.type !== "string" || typeof data.key !== "string") return;
    for (const listener of [...listeners]) listener(data as TabMessage);
  };
  return channel;
}

/** 发给其他标签页（自己收不到）。 */
export function postToTabs(message: TabMessage): void {
  try {
    ensureChannel()?.postMessage(message);
  } catch (error) {
    // 磁盘上的内容已经写好了，通知失败不能反过来让那次写入失败。
    console.warn("[opennote] 通知其他标签页失败", error);
  }
}

/** 收同一个笔记本（`key`）的消息。返回退订函数。 */
export function onTabMessage(key: string, listener: (message: TabMessage) => void): () => void {
  const entry = (message: TabMessage): void => {
    if (message.key === key) listener(message);
  };
  listeners.add(entry);
  ensureChannel();
  return () => {
    listeners.delete(entry);
    if (listeners.size === 0 && channel) {
      channel.close();
      channel = null;
    }
  };
}

/** 没等到回答时多久再问一次（持锁的标签页可能还在接上，那时它不回答）。 */
const ASK_AGAIN_MS = 1000;

/**
 * 请持锁的标签页代办一件事，等到它回答为止。
 *
 * 没有超时：持锁的标签页关掉时浏览器会把锁交出来，那时由调用方中止 `signal`（reject `AbortError`）。
 * 对方办不成时 reject 它给的原因。
 */
export function askLockHolder(key: string, request: TabRequest, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const ask = (): void => postToTabs({ type: "ask", key, id, request });
    const off = onTabMessage(key, (message) => {
      if (message.type !== "answer" || message.id !== id) return;
      stop();
      if (message.error === undefined) resolve(message.result);
      else reject(new Error(message.error));
    });
    const timer = setInterval(ask, ASK_AGAIN_MS);
    const onAbort = (): void => {
      stop();
      reject(new DOMException("持锁的标签页换了", "AbortError"));
    };
    const stop = (): void => {
      clearInterval(timer);
      off();
      signal.removeEventListener("abort", onAbort);
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort);
    ask();
  });
}

/**
 * 持锁的标签页：答复 `askLockHolder`。
 *
 * `handle` 返回 `null` = 现在还办不了（同步还没接上），不回答，对方会再问。
 * 同一个问题问几次都只办一次。返回停止函数：停了之后办完的也不再回答 —— 那时这个标签页
 * 已经不管这个笔记本了，它的结论不算数，由接手的标签页重新办。
 */
export function answerTabs(key: string, handle: (request: TabRequest) => Promise<unknown> | null): () => void {
  const running = new Set<string>();
  const answered = new Map<string, TabMessage>();
  let stopped = false;
  const off = onTabMessage(key, (message) => {
    if (message.type !== "ask" || running.has(message.id)) return;
    const { id } = message;
    const before = answered.get(id);
    if (before) {
      postToTabs(before);
      return;
    }
    const work = handle(message.request);
    if (work === null) return;
    running.add(id);
    void work
      .then(
        (result): TabMessage => ({ type: "answer", key, id, result }),
        (error: unknown): TabMessage => ({ type: "answer", key, id, error: error instanceof Error ? error.message : String(error) }),
      )
      .then((answer) => {
        running.delete(id);
        answered.set(id, answer);
        // 只为「回答和重问擦肩而过」留着，几份就够。
        if (answered.size > 20) answered.delete(answered.keys().next().value!);
        if (!stopped) postToTabs(answer);
      });
  });
  return () => {
    stopped = true;
    off();
  };
}
