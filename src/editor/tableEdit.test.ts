import { EditorSelection, EditorState, type Transaction, type TransactionSpec } from "@codemirror/state";
import type { Command, EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { markdownSupport } from "./markdown";
import { opennoteParser } from "./mdExtensions";
import { canEditTable, editTable, nextTableCell, previousTableCell, type TableEdit } from "./tableEdit";
import { clearTableWidths, rememberTableWidths, splitTableRow, tableMetricKey, tableWidthsFor } from "./tableMetrics";
import { freezeParseClock } from "./parseClock.test-helper";

freezeParseClock();

/** `‸` 是光标；有两个时是选区。 */
function parse(marked: string) {
  const parts = marked.split("‸");
  const anchor = parts[0].length;
  return { doc: parts.join(""), anchor, head: parts.length > 2 ? anchor + parts[1].length : anchor };
}

function show(state: EditorState): string {
  const { from, to } = state.selection.main;
  const doc = state.doc.toString();
  return from === to ? `${doc.slice(0, from)}‸${doc.slice(from)}` : `${doc.slice(0, from)}‸${doc.slice(from, to)}‸${doc.slice(to)}`;
}

function run(command: Command, marked: string, readOnly = false) {
  const { doc, anchor, head } = parse(marked);
  let state = EditorState.create({ doc, selection: { anchor, head }, extensions: [markdownSupport, EditorState.readOnly.of(readOnly)] });
  const view = {
    get state() { return state; },
    dispatch: (spec: TransactionSpec | Transaction) => { state = "newDoc" in spec ? spec.state : state.update(spec).state; },
  } as unknown as EditorView;
  return { handled: command(view), after: show(state), state };
}

function tables(source: string): { count: number; rows: number } {
  const seen = { count: 0, rows: 0 };
  opennoteParser.parse(source).iterate({
    enter: ({ name }) => {
      if (name === "Table") seen.count += 1;
      if (name === "TableRow") seen.rows += 1;
    },
  });
  return seen;
}

const T = (head: string, ...body: string[]) => [head, "| - | - |", ...body].join("\n");

describe("Tab / Shift+Tab：在单元格间移动", () => {
  it.each([
    ["同一行的下一格", T("| ‸a | b |", "| 1 | 2 |"), T("| a | ‸b‸ |", "| 1 | 2 |")],
    ["表头最后一格跳过分隔行", T("| a | b‸ |", "| 1 | 2 |"), T("| a | b |", "| ‸1‸ | 2 |")],
    ["选中着一格时从这一格往后", T("| a | b |", "| ‸1‸ | 2 |"), T("| a | b |", "| 1 | ‸2‸ |")],
    ["空格子只放光标", T("| a‸ |  |", "| 1 | 2 |"), T("| a | ‸ |", "| 1 | 2 |")],
    ["挨着的两根竖线：补出空格再进去", T("| a‸ ||", "| 1 | 2 |"), T("| a | ‸ |", "| 1 | 2 |")],
    ["单元格里转义的竖线不算分格", T("| a‸ \\| c | b |", "| 1 | 2 |"), T("| a \\| c | ‸b‸ |", "| 1 | 2 |")],
    ["行首行尾省略竖线", "a‸ | b\n-- | --\n1 | 2", "a | ‸b‸\n-- | --\n1 | 2"],
    ["这一行少写了一格：补上再进去", T("| a | b |", "| 1‸ |", "| 3 | 4 |"), T("| a | b |", "| 1 | ‸ |", "| 3 | 4 |")],
    ["最后一格新起一行", T("| a | b |", "| 1 | 2‸ |"), T("| a | b |", "| 1 | 2 |", "| ‸ |  |")],
    ["只有表头时新起第一行", T("| a | b‸ |"), T("| a | b |", "| ‸ |  |")],
    ["光标在行尾竖线后面", `${T("| a | b |", "| 1 | 2 |‸")}\n\n后文`, `${T("| a | b |", "| 1 | 2 |", "| ‸ |  |")}\n\n后文`],
  ])("Tab：%s", (_, before, after) => {
    const result = run(nextTableCell, before);
    expect(result.handled).toBe(true);
    expect(result.after).toBe(after);
  });

  it.each([
    ["上一格", T("| a | b‸ |", "| 1 | 2 |"), T("| ‸a‸ | b |", "| 1 | 2 |")],
    ["第一格回到上一行最后一格", T("| a | b |", "| 1 | 2 |", "| ‸3 | 4 |"), T("| a | b |", "| 1 | ‸2‸ |", "| 3 | 4 |")],
    ["正文第一格跳过分隔行回表头", T("| a | b |", "| ‸1 | 2 |"), T("| a | ‸b‸ |", "| 1 | 2 |")],
    ["第一格原地不动，也不缩进", T("| ‸a | b |", "| 1 | 2 |"), T("| ‸a | b |", "| 1 | 2 |")],
  ])("Shift+Tab：%s", (_, before, after) => {
    const result = run(previousTableCell, before);
    expect(result.handled).toBe(true);
    expect(result.after).toBe(after);
  });

  it.each([
    ["引用里", "> | a | b |\n> | - | - |\n> | 1 | 2‸ |", "> | a | b |\n> | - | - |\n> | 1 | 2 |\n> | ‸ |  |"],
    ["列表里", "- 项\n\n  | a | b |\n  | - | - |\n  | 1 | 2‸ |", "- 项\n\n  | a | b |\n  | - | - |\n  | 1 | 2 |\n  | ‸ |  |"],
    ["与列表标记同一行", "- | a | b‸ |\n  | - | - |", "- | a | b |\n  | - | - |\n  | ‸ |  |"],
  ])("%s新起的一行照抄前缀，仍是同一张表", (_, before, after) => {
    const result = run(nextTableCell, before);
    expect(result.after).toBe(after);
    expect(tables(result.state.doc.toString()).count).toBe(1);
  });

  it("表格外面、跨出表格的选区、多光标、只读时不接管", () => {
    const table = T("| a | b |", "| 1 | 2 |");
    expect(run(nextTableCell, `前‸文\n\n${table}`).handled).toBe(false);
    expect(run(nextTableCell, `‸前文\n\n${table}‸`).handled).toBe(false);
    expect(run(nextTableCell, T("| ‸a | b |"), true).handled).toBe(false);
    let state = EditorState.create({
      doc: table,
      selection: EditorSelection.create([EditorSelection.cursor(2), EditorSelection.cursor(6)]),
      extensions: [markdownSupport, EditorState.allowMultipleSelections.of(true)],
    });
    const view = { get state() { return state; }, dispatch: () => { state = null as never; } } as unknown as EditorView;
    expect(nextTableCell(view)).toBe(false);
  });
});

describe("增删行列", () => {
  it.each<[string, TableEdit, string, string]>([
    ["下方插入行，留在同一列", "rowBelow", T("| a | b |", "| 1 | 2‸ |", "| 3 | 4 |"), T("| a | b |", "| 1 | 2 |", "|  | ‸ |", "| 3 | 4 |")],
    ["表头下方插入行", "rowBelow", T("| a‸ | b |", "| 1 | 2 |"), T("| a | b |", "| ‸ |  |", "| 1 | 2 |")],
    ["上方插入行", "rowAbove", T("| a | b |", "| 1‸ | 2 |"), T("| a | b |", "| ‸ |  |", "| 1 | 2 |")],
    ["左侧插入列", "columnLeft", T("| a‸ | b |", "| 1 | 2 |"), "| ‸ | a | b |\n| --- | - | - |\n|  | 1 | 2 |"],
    ["右侧插入列", "columnRight", T("| a | b |", "| 1‸ | 2 |"), "| a |  | b |\n| - | --- | - |\n| 1 | ‸ | 2 |"],
    ["最后一列右侧", "columnRight", T("| a | b |", "| 1 | 2‸ |"), "| a | b |  |\n| - | - | --- |\n| 1 | 2 | ‸ |"],
    ["省略竖线的表格左侧插入列", "columnLeft", "a‸ | b\n-- | --\n1 | 2", "| ‸ | a | b\n| --- | -- | --\n|  | 1 | 2"],
    ["省略竖线的表格最后一列右侧", "columnRight", "a | b‸\n-- | --\n1 | 2", "a | b | ‸ |\n-- | -- | --- |\n1 | 2 |  |"],
    ["少写了几格的行不动", "columnRight", T("| a | b‸ |", "| 1 |"), "| a | b | ‸ |\n| - | - | --- |\n| 1 |"],
    ["删除行，光标去下一行", "deleteRow", T("| a | b |", "| 1 | 2‸ |", "| 3 | 4 |"), T("| a | b |", "| 3 | ‸4‸ |")],
    ["删除最后一行，光标去上一行", "deleteRow", T("| a | b |", "| 1 | 2 |", "| 3‸ | 4 |"), T("| a | b |", "| ‸1‸ | 2 |")],
    ["删掉唯一一行正文，光标回表头", "deleteRow", T("| a | b |", "| 1 | 2‸ |"), T("| a | ‸b‸ |")],
    ["删除第一列", "deleteColumn", T("| a‸ | b |", "| 1 | 2 |"), "| ‸b‸ |\n| - |\n| 2 |"],
    ["删除最后一列", "deleteColumn", "| a | b | c |\n| - | - | - |\n| 1 | 2 | 3‸ |", T("| a | b |", "| 1 | ‸2‸ |")],
    ["省略竖线的表格删到只剩一列", "deleteColumn", "a | b‸\n-- | --\n1 | 2", "| ‸a‸ |\n| -- |\n| 1 |"],
    ["省略竖线的表格删掉第一列", "deleteColumn", "a‸ | b | c\n:- | - | -\n1 | 2 | 3", "| ‸b‸ | c\n| - | -\n| 2 | 3"],
  ])("%s", (_, edit, before, after) => {
    const result = run(editTable(edit), before);
    expect(result.after).toBe(after);
    expect(tables(result.state.doc.toString()).count).toBe(1);
  });

  it("引用、列表里的前缀不受影响", () => {
    const quoted = "> | a | b |\n> | - | - |\n> | 1‸ | 2 |";
    expect(run(editTable("columnLeft"), quoted).after).toBe("> |  | a | b |\n> | --- | - | - |\n> | ‸ | 1 | 2 |");
    expect(run(editTable("rowAbove"), quoted).after).toBe("> | a | b |\n> | - | - |\n> | ‸ |  |\n> | 1 | 2 |");
    expect(run(editTable("deleteColumn"), "- | a‸ | b |\n  | - | - |").after).toBe("- | ‸b‸ |\n  | - |");
  });

  it("增删列之后，其余各列还是量到的宽度", () => {
    clearTableWidths();
    const table = T("| a | b‸ |", "| 1 | 2 |");
    const [a, b] = [{ track: 60, content: 40 }, { track: 90, content: 70 }];
    rememberTableWidths(tableMetricKey(parse(table).doc), [a, b]);
    const wider = run(editTable("columnRight"), table);
    expect(tableWidthsFor(tableMetricKey(wider.state.doc.toString()))).toEqual([a, b, { track: 68, content: 48 }]);
    const narrower = run(editTable("deleteColumn"), table);
    expect(tableWidthsFor(tableMetricKey(narrower.state.doc.toString()))).toEqual([a]);
  });

  it("做不了的事不提供：表头上方加行、删表头、删唯一一列、表格外面、只读", () => {
    const can = (marked: string, edit: TableEdit, readOnly = false) => {
      const { doc, anchor } = parse(marked);
      return canEditTable(EditorState.create({ doc, selection: { anchor }, extensions: [markdownSupport, EditorState.readOnly.of(readOnly)] }), edit);
    };
    const head = T("| a‸ | b |", "| 1 | 2 |");
    expect(can(head, "rowAbove")).toBe(false);
    expect(can(head, "deleteRow")).toBe(false);
    expect(can(head, "rowBelow")).toBe(true);
    expect(can(head, "rowBelow", true)).toBe(false);
    expect(can("| a‸ |\n| - |\n| 1 |", "deleteColumn")).toBe(false);
    expect(can("正文‸", "rowBelow")).toBe(false);
  });
});

describe("splitTableRow：空格子与收尾的竖线", () => {
  const cut = (text: string) => {
    const { cells, segments } = splitTableRow(text);
    return [cells, segments].map((ranges) => ranges.map(({ from, to }) => text.slice(from, to)));
  };
  it.each([
    ["全空的一行", "|  |  |", ["  ", "  "], ["|  ", "|  |"]],
    ["最后一格是空的", "| a |  |", [" a ", "  "], ["| a ", "|  |"]],
    ["零宽的最后一格", "| a ||", [" a ", ""], ["| a ", "||"]],
    ["行尾有空格", "| a | b |  ", [" a ", " b "], ["| a ", "| b |  "]],
    ["省略行尾竖线", "| a | b", [" a ", " b"], ["| a ", "| b"]],
  ])("%s", (_, text, cells, segments) => {
    expect(cut(text)).toEqual([cells, segments]);
  });
});
