import { EditorSelection, type EditorState, type SelectionRange } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

/**
 * 三击选中整行：只选这一行的文字，不带行尾换行符。
 *
 * CodeMirror 自带的三击会把换行符也算进选区，选区末端于是落在下一行行首：高亮铺到行尾之外，
 * 下一行被当成光标所在行露出语法符号，看着像「下一行也选中了」；删除还会把两行接到一起。
 *
 * 折行的长段落是同一个源码行，三击选中整段。从 `anchorPos` 拖到 `headPos` 时按整行扩展。
 */
export function wholeLineRange(state: EditorState, anchorPos: number, headPos: number): SelectionRange {
  const anchor = state.doc.lineAt(anchorPos);
  const head = state.doc.lineAt(headPos);
  return head.from < anchor.from
    ? EditorSelection.range(anchor.to, head.from)
    : EditorSelection.range(anchor.from, head.to);
}

export const tripleClickSelectsLine = EditorView.mouseSelectionStyle.of((view, start) => {
  if (start.button !== 0 || start.detail < 3) return null;
  const posAt = (event: MouseEvent) => view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
  let anchorPos = posAt(start);
  let before = view.state.selection;
  return {
    update(update) {
      if (!update.docChanged) return;
      anchorPos = update.changes.mapPos(anchorPos);
      before = before.map(update.changes);
    },
    get(event, extend, multiple) {
      const range = wholeLineRange(view.state, anchorPos, posAt(event));
      if (extend) return before.replaceRange(before.main.extend(range.from, range.to));
      if (multiple) return before.addRange(range);
      return EditorSelection.create([range]);
    },
  };
});
