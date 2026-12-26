/**
 * 冲突的种类。
 *
 * 冲突只记在一处：同步账本里那条路径的 `pendingConflict`（`state.ts`）。写它的有两处 ——
 * 引擎比对时判出来的（`engine.ts`），和笔记还没落盘、远端新版已经到了磁盘的（`unsavedEdit.ts`）；
 * 界面的清单从账本取（`appSync.ts`），裁决后从账本里去掉（`resolution.ts`）。
 *
 * | 本地 | 远端 | 内容 | 动作 |
 * | --- | --- | --- | --- |
 * | 改了 | 改了 | **相同** | **判为已同步**，不进冲突（false conflict，Unison 术语） |
 * | 改了 | 改了 | 不同 | → 冲突 `both-modified` |
 * | 已删 | 改了 | —— | → 冲突 `deleted-locally-modified-remotely` |
 * | 改了 | 已删 | —— | → 冲突 `deleted-remotely-modified-locally` |
 *
 * `case-fold-collision` 是落盘前的额外保护：两个名字在大小写不敏感的磁盘上是同一个文件。
 */
export type ConflictKind =
  | "both-modified"
  | "deleted-locally-modified-remotely"
  | "deleted-remotely-modified-locally"
  | "case-fold-collision";
