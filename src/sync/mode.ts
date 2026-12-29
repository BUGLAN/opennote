/**
 * 库层与同步层之间的一个口子：**有未落盘内容的笔记，磁盘上却出现了别的版本，怎么办**。
 *
 * | 处境 | 正确处置 |
 * | --- | --- |
 * | **没开同步**（本地编辑器 / git pull / 网盘） | **磁盘赢**：未保存文本进隐藏前像，采纳磁盘（D3） |
 * | **没开同步，但那一版是另一个标签页写的** | 编辑器内容写进磁盘，那一版进历史并提示（库层自己做，不经过这里） |
 * | **开着同步** | **只报不猜**：编辑器内容不动，两版作为一条冲突记进同步账本，用户在冲突面板里裁决 |
 *
 * 第二种要改账本，而库层不认识账本（方向永远是 data/ → sync/，且 `appSync` 反过来要用库层）。
 * 所以由同步层在接上之后把处理函数登记在这里，库层只管调用；没有登记 = 没开同步。
 *
 * 它是**进程级**的：同一时刻只有一个活动笔记本（与 `library.ts` 的 `generation` 同一条前提）。
 */

/** 一篇「内存里有未落盘内容、磁盘上是别的版本」的笔记。由库层提供，读写与记账都归库层。 */
export interface UnsavedEdit {
  /** 工作区相对路径。 */
  path: string;
  /**
   * 重新核对一遍两边：内存里最新的正文，和磁盘上此刻的正文（`null` = 文件已经不在了）。
   * 返回 `null` = 不需要处理了（两边已经一样、笔记被关掉或换了笔记本）。
   */
  compare(): Promise<{ content: string; disk: string | null } | null>;
  /** 把 `content` 写进磁盘。`false` = 这篇笔记已经不在这个名字上了，没有写。 */
  write(content: string): Promise<boolean>;
  /** 要等很久才轮得到处理：先把编辑器的内容留一份在历史里。 */
  backup(content: string): Promise<void>;
}

/**
 * - `kept`：编辑器那一版已经写进磁盘，冲突已进账本；
 * - `settled`：核对时发现已经不需要处理；
 * - `disk-wins`：这一篇不归同步管（被忽略的路径、本机其他程序删掉的文件……），按没开同步处理。
 */
export type KeepOutcome = "kept" | "settled" | "disk-wins";

export type UnsavedEditKeeper = (edit: UnsavedEdit) => Promise<KeepOutcome>;

let keeper: UnsavedEditKeeper | null = null;

/** 当前笔记本的处理函数；`null` = 没开同步。 */
export function unsavedEditKeeper(): UnsavedEditKeeper | null {
  return keeper;
}

/** 同步接上时登记，断开 / 关笔记本时传 `null`。 */
export function setUnsavedEditKeeper(next: UnsavedEditKeeper | null): void {
  keeper = next;
}
