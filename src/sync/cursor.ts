/**
 * 增量同步的游标（`/v1/changes?since=` 的那个 `since`）保存在哪。
 *
 * ## 为什么是 `localStorage`，不是 `.opennote/`
 *
 * 设计文档 §3.7 把这件事写死了：**游标是「我拉到哪了」，它属于设备，不属于笔记本**。
 * `.opennote/` 会跟着笔记本目录被拷贝、被导出、被带进 `.git` ——
 * 一旦游标跟着走，第二台设备会「继承」一个它从没拉过的位置，
 * 然后**静默漏掉中间所有变更**。这是那一节点名的、最难查的一类故障。
 *
 * 所以：
 * - 游标 → `localStorage`（每设备一份，不随目录走）；
 * - 账本（`localHash` / `remoteHash`）→ `.opennote/sync.json`（跟着目录走，回答「我改没改」）。
 *
 * ## 丢了怎么办
 *
 * 丢了（清站点数据 / 换设备 / 隐私模式）就当没有 —— 下一次同步 `since = null`，
 * 退化成**全树比对**。那是正确但更慢的路径，**方向是安全的**：
 * 宁可多拉一遍，不可漏拉一条。
 *
 * ## 账本被还原成旧备份怎么办
 *
 * 账本跟着目录走，会被 Time Machine / 网盘回滚；游标在站点存储里，不会跟着回滚。
 * 只看游标，备份之后的变更就永远跳过了。所以游标与账本之间有一个**版本号**：
 *
 * - 游标每前进一次换一个新的随机版本号，账本（`cursorVersion`）和游标各记一份；
 * - 读游标时两边对不上 ⇒ 当作没有游标，走一次全树，之后恢复增量。
 *
 * 版本号的含义是「这份账本至少看到过这个游标」。一轮中途的账本落盘**不换**版本号：
 * 那时账本只会比游标新，从旧游标重问一遍变更是安全的，不必为一次崩溃多列一次树。
 *
 * 存取都走 `cursorForLedger()` / `advanceCursor()`，不要直接拿 `store.load()` 的游标去用。
 */

import type { SyncLedger } from "./state";

/** 存储键前缀（后接 notebookId）。带版本号，换格式时不会把旧值当新格式读。 */
export const SYNC_CURSOR_KEY_PREFIX = "opennote.sync.cursor.v2.";

/** 存下来的游标，连同它对应的账本版本号（`SyncLedger.cursorVersion`）。 */
export interface StoredCursor {
  cursor: string;
  ledgerVersion: string;
}

export interface CursorStore {
  /** 取这个笔记本上一次同步到达的游标；没有（或坏了）返回 `null`。 */
  load(notebookId: string): StoredCursor | null;
  /** 记下游标；`null` = 清掉（换账号 / 换笔记本时用）。 */
  save(notebookId: string, value: StoredCursor | null): void;
  clear(notebookId: string): void;
}

/** 这份账本能接着用的游标；没有存过、或版本号对不上（账本被还原过 / 旧账本）⇒ `null`，走全树。 */
export function cursorForLedger(store: CursorStore, key: string, ledger: SyncLedger): string | null {
  const stored = store.load(key);
  return stored !== null && stored.ledgerVersion === ledger.cursorVersion ? stored.cursor : null;
}

/**
 * 一轮结束时推进游标，并给账本换上对应的版本号（调用方随后落盘账本）。
 *
 * 游标存下了、账本还没落盘就崩溃 ⇒ 下次对不上，多走一次全树 —— 不会漏。
 * 游标没动就不换：版本号仍然说得对。
 */
export function advanceCursor(store: CursorStore, key: string, ledger: SyncLedger, cursor: string): void {
  if (cursorForLedger(store, key, ledger) === cursor) return;
  ledger.cursorVersion = createCursorVersion();
  store.save(key, { cursor, ledgerVersion: ledger.cursorVersion });
}

/**
 * 随机而不是递增：回滚之后再递增，会与别的备份里的号撞上，对不上的就被当成对得上。
 * 用 `getRandomValues` 而不是 `randomUUID`：后者在局域网 http 页面里不存在。
 */
function createCursorVersion(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function parseStoredCursor(raw: string): StoredCursor | null {
  let parsed: Partial<StoredCursor> | null;
  try {
    parsed = JSON.parse(raw) as Partial<StoredCursor> | null;
  } catch {
    return null;
  }
  if (typeof parsed?.cursor !== "string" || typeof parsed.ledgerVersion !== "string") return null;
  return { cursor: parsed.cursor, ledgerVersion: parsed.ledgerVersion };
}

/** 只用到 `localStorage` 的这三个方法（传别的实现也能用，便于测试）。 */
export interface CursorStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * 内存实现（测试用；也是「站点存储被禁用」时的退化实现）。
 *
 * 退化到内存意味着「这次运行内增量，重启就全量」—— 慢一点，但绝不会漏。
 */
export function createMemoryCursorStore(initial: Record<string, StoredCursor> = {}): CursorStore {
  const map = new Map(Object.entries(initial));
  return {
    load: (notebookId) => map.get(notebookId) ?? null,
    save: (notebookId, value) => {
      if (value === null) map.delete(notebookId);
      else map.set(notebookId, value);
    },
    clear: (notebookId) => void map.delete(notebookId),
  };
}

/**
 * `localStorage` 实现。
 *
 * 存储被禁用（隐私模式 / 站点数据被阻止）时**不抛**：退回「只用内存」。
 * 抛出去会让整个同步起不来，而那不是这里该背的锅 —— 游标只是优化。
 */
export function createWebCursorStore(
  storage?: CursorStorageLike,
  options: { onUnavailable?: (reason: string) => void } = {},
): CursorStore {
  const backing = storage ?? (typeof localStorage === "undefined" ? null : localStorage);
  const memory = new Map<string, StoredCursor>();
  let warned = false;
  const warn = (reason: string): void => {
    if (warned) return;
    warned = true;
    options.onUnavailable?.(reason);
  };

  const key = (notebookId: string): string => `${SYNC_CURSOR_KEY_PREFIX}${notebookId}`;

  return {
    load(notebookId) {
      if (!backing) return memory.get(notebookId) ?? null;
      try {
        const raw = backing.getItem(key(notebookId));
        return raw === null || raw === "" ? (memory.get(notebookId) ?? null) : parseStoredCursor(raw);
      } catch (error) {
        warn(error instanceof Error ? error.message : String(error));
        return memory.get(notebookId) ?? null;
      }
    },
    save(notebookId, value) {
      if (value === null) {
        memory.delete(notebookId);
        if (!backing) return;
        try {
          backing.removeItem(key(notebookId));
        } catch {
          /* 删不掉也没有可做的 */
        }
        return;
      }
      memory.set(notebookId, value);
      if (!backing) return;
      try {
        backing.setItem(key(notebookId), JSON.stringify(value));
      } catch (error) {
        warn(error instanceof Error ? error.message : String(error));
      }
    },
    clear(notebookId) {
      memory.delete(notebookId);
      if (!backing) return;
      try {
        backing.removeItem(key(notebookId));
      } catch {
        /* 同上 */
      }
    },
  };
}

/**
 * 按宿主挑一个实现。
 *
 * 桌面端与网页端都用 `localStorage`：游标的性质是「本机、可丢、丢了只影响快慢」，
 * 不需要进主进程（那是给密钥与令牌用的，见 `keys.ts`）。
 */
export function resolveCursorStore(): CursorStore {
  return createWebCursorStore();
}
