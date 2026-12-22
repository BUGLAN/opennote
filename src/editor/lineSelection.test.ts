import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, type MouseSelectionStyle } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { tripleClickSelectsLine } from "./lineSelection";

const DOC = "第一行\n第二行\n\n- 列表项\n最后一行";
const at = (text: string) => DOC.indexOf(text);

/** 不起真实布局：`clientX` 直接当文档位置用。 */
function press(detail: number, pos: number, selection = EditorSelection.single(0)) {
  const state = EditorState.create({
    doc: DOC,
    selection,
    extensions: [tripleClickSelectsLine, EditorState.allowMultipleSelections.of(true)],
  });
  const view = { state, posAtCoords: ({ x }: { x: number }) => x } as unknown as EditorView;
  const [make] = state.facet(EditorView.mouseSelectionStyle);
  const style = make(view, { button: 0, detail, clientX: pos, clientY: 0 } as MouseEvent);
  const move = (to: number, extend = false, multiple = false) =>
    (style as MouseSelectionStyle).get({ clientX: to, clientY: 0 } as MouseEvent, extend, multiple);
  return { state, style, move };
}

const text = (state: EditorState, selection: EditorSelection) =>
  state.sliceDoc(selection.main.from, selection.main.to);

describe("三击选中一行", () => {
  it.each(["第一行", "- 列表项", "最后一行"])("「%s」只选文字，不带换行符", (line) => {
    const { state, move } = press(3, at(line) + 1);
    expect(text(state, move(at(line) + 1))).toBe(line);
  });

  it("空行上只放光标", () => {
    const empty = at("\n\n") + 1;
    expect(press(3, empty).move(empty).main.empty).toBe(true);
  });

  it("拖动时按整行扩展，方向跟着鼠标", () => {
    const down = press(3, at("第一行") + 1);
    expect(text(down.state, down.move(at("第二行") + 1))).toBe("第一行\n第二行");
    const up = press(3, at("第二行") + 1);
    const selection = up.move(at("第一行") + 1);
    expect(text(up.state, selection)).toBe("第一行\n第二行");
    expect(selection.main.head).toBe(0);
  });

  it("按住 Shift 从原选区扩展，按住 Ctrl/⌘ 追加选区", () => {
    const pos = at("第二行") + 1;
    const extended = press(3, pos);
    expect(text(extended.state, extended.move(pos, true))).toBe("第一行\n第二行");
    expect(press(3, pos).move(pos, false, true).ranges).toHaveLength(2);
  });

  it("单击、双击仍走 CodeMirror 自带的行为", () => {
    expect(press(1, 1).style).toBeNull();
    expect(press(2, 1).style).toBeNull();
  });
});
