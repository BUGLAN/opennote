import { describe, expect, it } from "vitest";
import type { Id } from "../data/types";
import { noteRowKey, type TreeRow } from "./fileTreeRows";
import { createTreeLocator } from "./treeLocate";

const rowsOf = (...ids: Id[]): TreeRow[] =>
  ids.map((id) => ({ kind: "note", key: noteRowKey(id), id, depth: 0, pos: 1, size: 1 }));
const always = (): boolean => true;

/** 笔记本 `nb` 开着、当前是 `id`，恢复时那一次定位已经做完。 */
function opened(id: Id) {
  const locator = createTreeLocator();
  locator.track("nb", id);
  locator.next(rowsOf(id), always);
  return locator;
}

describe("createTreeLocator", () => {
  it("换了笔记：行在就直接滚，只滚一次", () => {
    const locator = opened("a");
    locator.track("nb", "b");
    expect(locator.next(rowsOf("a", "b"), always)).toEqual({ kind: "scroll", index: 1 });
    expect(locator.next(rowsOf("a", "b"), always)).toBeNull();
  });

  it("行还收着：先展开，下一次渲染再滚", () => {
    const locator = opened("a");
    locator.track("nb", "x/b");
    expect(locator.next(rowsOf("a"), always)).toEqual({ kind: "expand", id: "x/b" });
    locator.track("nb", "x/b");
    expect(locator.next(rowsOf("x/b", "a"), always)).toEqual({ kind: "scroll", index: 0 });
  });

  it("笔记没换（打字、保存、同步都会重新渲染）：手动收起后不再展开", () => {
    const locator = opened("x/a");
    for (let times = 0; times < 3; times += 1) {
      locator.track("nb", "x/a");
      expect(locator.next(rowsOf(), always)).toBeNull();
    }
  });

  it("改名、移动（含整个文件夹）：还是同一篇", () => {
    const locator = opened("x/a");
    locator.remap((id) => id.replace(/^x\//, "y/"));
    locator.track("nb", "y/a");
    expect(locator.next(rowsOf(), always)).toBeNull();
  });

  it("点树里的行打开：不滚，之后从别处换笔记照常", () => {
    const locator = opened("a");
    locator.seen("b");
    locator.track("nb", "b");
    expect(locator.next(rowsOf("a", "b"), always)).toBeNull();
    locator.track("nb", "a");
    expect(locator.next(rowsOf("a", "b"), always)).toEqual({ kind: "scroll", index: 0 });
  });

  it("树没显示时欠着：显示出来再定位最后那一篇，换回原来的也算", () => {
    const locator = opened("a");
    locator.track("nb", "b");
    locator.track("nb", "c");
    expect(locator.next(rowsOf("a", "b", "c"), always)).toEqual({ kind: "scroll", index: 2 });
  });

  it("恢复上次的笔记（启动、切换笔记本）：只滚，不展开收着的文件夹", () => {
    const locator = createTreeLocator();
    locator.track(null, "x/a");
    expect(locator.next(rowsOf(), always)).toBeNull();
    locator.track("nb", "x/a");
    expect(locator.next(rowsOf(), always)).toBeNull();
    locator.track("nb2", "b");
    expect(locator.next(rowsOf("a", "b"), always)).toEqual({ kind: "scroll", index: 1 });
  });

  it("恢复之后、树显示之前又换了笔记：照常展开", () => {
    const locator = createTreeLocator();
    locator.track("nb", "a");
    locator.track("nb", "x/b");
    expect(locator.next(rowsOf("a"), always)).toEqual({ kind: "expand", id: "x/b" });
  });

  it("笔记不在树里（回收站里打开的）：不动；关掉所有标签：不动", () => {
    const locator = opened("a");
    locator.track("nb", ".opennote/trash/b");
    expect(locator.next(rowsOf("a"), () => false)).toBeNull();
    locator.track("nb", null);
    expect(locator.next(rowsOf("a"), always)).toBeNull();
    // 关掉以后再打开同一篇，也是重新打开。
    locator.track("nb", "a");
    expect(locator.next(rowsOf("a"), always)).toEqual({ kind: "scroll", index: 0 });
  });
});
