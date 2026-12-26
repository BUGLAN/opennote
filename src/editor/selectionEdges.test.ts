import { describe, expect, it } from "vitest";
import { alignSpan, edgeDrift } from "./selectionEdges";

const line = (paddingLeft: string, textIndent = "0px", paddingRight = "2px") => ({ paddingLeft, paddingRight, textIndent });
/** 正文栏：左边 100、宽 700，普通段落的文字从 102 到 798。 */
const column = { left: 100, width: 700 };

describe("第一个渲染行带缩进时，多行选区的左右边仍对齐普通段落", () => {
  it("普通段落、悬挂缩进的列表开头时没有偏差", () => {
    expect(edgeDrift(line("2px"))).toEqual({ left: 0, right: 0 });
    expect(edgeDrift(line("14.375px", "-12.375px"))).toEqual({ left: 0, right: 0 });
  });

  it("引用开头：整块左边从 114 移回 102，从文字中间开始的那一行不动", () => {
    const drift = edgeDrift(line("14px"));
    expect(drift).toEqual({ left: 12, right: 0 });
    expect(alignSpan({ left: 114, width: 684 }, column, drift)).toEqual({ left: 102, width: 696 });
    expect(alignSpan({ left: 168, width: 630 }, column, drift)).toEqual({ left: 168, width: 630 });
  });

  it("代码块开头：左右两边都移回去", () => {
    const drift = edgeDrift(line("14px", "0px", "14px"));
    expect(alignSpan({ left: 114, width: 672 }, column, drift)).toEqual({ left: 102, width: 696 });
    // 最后一行在文字中间结束，右边不动。
    expect(alignSpan({ left: 114, width: 80 }, column, drift)).toEqual({ left: 102, width: 92 });
  });

  it("表格行开头（没有内边距）：两边各收回 2px", () => {
    const drift = edgeDrift(line("0px", "0px", "0px"));
    expect(alignSpan({ left: 100, width: 700 }, column, drift)).toEqual({ left: 102, width: 696 });
  });
});
