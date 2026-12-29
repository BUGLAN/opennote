/**
 * 按路径排队：碰到同一条路径（或它的上级、下级目录）的操作一个接一个做，互不相干的照常并行。
 *
 * 用途只有一个：让「先核对磁盘上是不是我以为的那一版，再写」成为**一步**。
 * 同步写盘与应用自己的保存走同一个队列，核对和写入之间就插不进对方的写入。
 *
 * 不会死锁：每个操作只等**排在它前面**的，且一次把要占的路径报全。
 * 唯一的禁忌是在队列里再去排同一条路径 —— 见 `writeObserver.ts` 的 `withPathExclusive`。
 */

interface Slot {
  keys: string[];
  done: Promise<void>;
}

/**
 * 排队用的键。大小写和 Unicode 形态一律折叠：macOS / Windows 上 `A.md` 与 `a.md` 是同一个文件，
 * 在区分大小写的磁盘上折叠只是多等一会儿，不影响结果。
 */
export function queueKey(path: string): string {
  return path.replace(/\\/g, "/").split("/").filter((segment) => segment !== "" && segment !== ".").join("/").normalize("NFC").toLowerCase();
}

/** 同一条路径，或一个是另一个的上级目录（删目录 / 移目录会动到里面的文件）。 */
function overlaps(a: string, b: string): boolean {
  return a === b || a === "" || b === "" || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export class PathQueue {
  /** 正在做的和在等的，按到达顺序。 */
  private readonly slots = new Set<Slot>();

  async run<T>(paths: readonly string[], task: () => Promise<T>): Promise<T> {
    const keys = paths.map(queueKey);
    const ahead = [...this.slots].filter((slot) => slot.keys.some((held) => keys.some((key) => overlaps(held, key))));
    let release!: () => void;
    const slot: Slot = { keys, done: new Promise<void>((resolve) => { release = resolve; }) };
    this.slots.add(slot);
    try {
      if (ahead.length > 0) await Promise.all(ahead.map((item) => item.done));
      return await task();
    } finally {
      // 前一个失败不影响后一个：`done` 只表示「轮到你了」，错误由各自的调用方收到。
      this.slots.delete(slot);
      release();
    }
  }
}
