import { syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState, Text, TransactionSpec } from "@codemirror/state";
import type { Command } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import {
  lastTableWidths,
  rememberTableWidths,
  splitTableRow,
  tableCellText,
  tableMetricKey,
  tableRows,
  tableWidthsFor,
  type TableCellRange,
} from "./tableMetrics";

/** 表格里的按键与增删行列。改的都是源码，撤销、同步看到的就是普通的文本改动。 */

interface TableRowSource {
  from: number;
  text: string;
  cells: TableCellRange[];
}

interface TableCursor {
  /** 表头、分隔行、正文各行。 */
  rows: TableRowSource[];
  /** 光标所在行；停在藏起来的分隔行上时算表头。 */
  row: number;
  column: number;
  columns: number;
}

export type TableEdit = "rowAbove" | "rowBelow" | "columnLeft" | "columnRight" | "deleteRow" | "deleteColumn";

const DELIMITER = 1;

function tableAround(state: EditorState, position: number): SyntaxNode | null {
  for (const side of [-1, 1] as const) {
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(position, side);
    while (node && node.name !== "Table") node = node.parent;
    if (node) return node;
  }
  return null;
}

function tableCursor(state: EditorState): TableCursor | null {
  const { main, ranges } = state.selection;
  if (state.readOnly || ranges.length > 1) return null;
  const table = tableAround(state, main.head);
  if (!table || (!main.empty && tableAround(state, main.anchor)?.from !== table.from)) return null;
  const rows = tableRows(table).map(({ from, to }) => {
    const text = state.sliceDoc(from, to);
    return { from, text, cells: splitTableRow(text).cells };
  });
  if (rows.length <= DELIMITER) return null;
  const line = state.doc.lineAt(main.head);
  const at = rows.findIndex(({ from }) => from >= line.from && from <= line.to);
  if (at < 0) return null;
  const columns = rows[DELIMITER].cells.length;
  const offset = main.head - rows[at].from;
  const column = rows[at].cells.filter(({ from }) => from <= offset).length - 1;
  return { rows, row: at === DELIMITER ? 0 : at, column: Math.min(Math.max(column, 0), columns - 1), columns };
}

const emptyRow = (columns: number) => `|${"  |".repeat(columns)}`;

/** 源码里少写了几格的行，补到 `count` 格。 */
function padRow(text: string, count: number): string {
  const missing = count - splitTableRow(text).cells.length;
  if (missing <= 0) return text;
  const body = text.trimEnd();
  const closed = splitTableRow(body).pipes.includes(body.length - 1);
  return `${body}${closed ? "" : " |"}${"  |".repeat(missing)}`;
}

/** 空格子不足两个空格时补足：光标要落在两个空格中间，才画在这一格里。 */
function openCell(text: string, column: number): string {
  const { from, to } = splitTableRow(text).cells[column];
  return to - from < 2 && !text.slice(from, to).trim() ? `${text.slice(0, from)}  ${text.slice(to)}` : text;
}

function insertCell(text: string, cells: TableCellRange[], column: number, cell: string): string {
  if (column >= cells.length) {
    const body = text.trimEnd();
    const closed = splitTableRow(body).pipes.includes(body.length - 1);
    return `${body}${closed ? "" : " |"}${cell}|`;
  }
  const { from } = cells[column];
  // 行首省略了竖线：补上，否则新加的空格子会被当成缩进
  return from === 0 ? `|${cell}| ${text}` : `${text.slice(0, from)}${cell}|${text.slice(from)}`;
}

function removeCell(text: string, cells: TableCellRange[], column: number): string {
  const { from, to } = cells[column];
  const rest = to < text.length ? text.slice(0, from) + text.slice(to + 1) : text.slice(0, Math.max(0, from - 1));
  const left = splitTableRow(rest).cells;
  // 只剩一列时两边的竖线都要有，否则它就不再是表格了
  if (left.length === 1) return `| ${rest.slice(left[0].from, left[0].to).trim()} |`;
  // 行首省略了竖线：补上，否则分隔行可能变成 `- | -`，成了列表项
  return from === 0 ? `| ${rest.trimStart()}` : rest;
}

/** 只替换真正变了的那一段。 */
function replaceRow({ from, text }: TableRowSource, next: string): ChangeSpec[] {
  if (next === text) return [];
  let start = 0;
  while (start < text.length && start < next.length && text[start] === next[start]) start += 1;
  let end = 0;
  while (end < text.length - start && end < next.length - start && text.at(-1 - end) === next.at(-1 - end)) end += 1;
  return [{ from: from + start, to: from + text.length - end, insert: next.slice(start, next.length - end) }];
}

/** 选中一格的文字（空格子只放光标），`text` 是改动之后的那一行。 */
function selectCell(from: number, text: string, column: number): { anchor: number; head: number } {
  const { cells } = splitTableRow(text);
  const cell = tableCellText(text, cells[Math.min(column, cells.length - 1)]);
  return { anchor: from + cell.from, head: from + cell.to };
}

/** 在 `row` 后面加一个空行，光标放进第 `column` 格。 */
function addRow(state: EditorState, { rows, columns }: TableCursor, row: number, column: number): TransactionSpec {
  const line = state.doc.lineAt(rows[row].from);
  const insert = state.lineBreak + state.sliceDoc(line.from, rows[row].from) + emptyRow(columns);
  const text = emptyRow(columns);
  return {
    changes: { from: line.to, insert },
    selection: selectCell(line.to + 1 + (rows[row].from - line.from), text, column),
  };
}

/** 往后（或往前）一格。最后一格往后新起一行；第一格往前原地不动。 */
function moveSpec(state: EditorState, cursor: TableCursor, direction: 1 | -1): TransactionSpec {
  const { rows, columns } = cursor;
  let row = cursor.row;
  let column = cursor.column + direction;
  if (column >= columns) {
    column = 0;
    row = row === 0 ? DELIMITER + 1 : row + 1;
    if (row >= rows.length) return addRow(state, cursor, rows.length - 1, 0);
  } else if (column < 0) {
    if (row === 0) return {};
    column = columns - 1;
    row = row === DELIMITER + 1 ? 0 : row - 1;
  }
  const text = openCell(padRow(rows[row].text, column + 1), column);
  return { changes: replaceRow(rows[row], text), selection: selectCell(rows[row].from, text, column) };
}

function editSpec(state: EditorState, cursor: TableCursor, edit: TableEdit): TransactionSpec | null {
  const { rows, row, column, columns } = cursor;
  switch (edit) {
    case "rowBelow":
      return addRow(state, cursor, row === 0 ? DELIMITER : row, column);
    case "rowAbove":
      return row === 0 ? null : addRow(state, cursor, row - 1, column);
    case "deleteRow": {
      if (row === 0) return null;
      const line = state.doc.lineAt(rows[row].from);
      const last = row === rows.length - 1;
      const target = !last ? row + 1 : row - 1 === DELIMITER ? 0 : row - 1;
      const { anchor, head } = selectCell(rows[target].from, rows[target].text, column);
      const shift = last ? 0 : line.to + 1 - line.from;
      return {
        changes: { from: line.from - 1, to: line.to },
        selection: { anchor: anchor - shift, head: head - shift },
      };
    }
    default: {
      if (edit === "deleteColumn" && columns === 1) return null;
      const at = edit === "columnRight" ? column + 1 : column;
      const next = rows.map(({ text, cells }, index) => {
        if (edit === "deleteColumn") return at < cells.length ? removeCell(text, cells, at) : text;
        // 本来就没写到这一列的行不用动：后面缺的格子照样是空的
        return at <= cells.length ? insertCell(text, cells, at, index === DELIMITER ? " --- " : "  ") : text;
      });
      const changes = state.changes(rows.flatMap((source, index) => replaceRow(source, next[index])));
      return {
        changes,
        selection: selectCell(changes.mapPos(rows[row].from, -1), next[row], Math.min(at, columns - (edit === "deleteColumn" ? 2 : 0))),
      };
    }
  }
}

/** 新加的空列先给这么宽（px），离开表格后按渲染出来的重新量。 */
const NEW_COLUMN_WIDTH = 48;

/**
 * 增删列之后光标还在表格里，没有机会渲染一遍重新量列宽：把已经量到的列宽照着增删一列，
 * 否则整张表会退回估算的宽度，竖线和表头底色都画不出来。
 */
function carryWidths(before: Text, after: Text, { rows, column, columns }: TableCursor, edit: TableEdit): void {
  const key = (doc: Text) => tableMetricKey(doc.sliceString(rows[0].from, doc.line(doc.lineAt(rows[0].from).number + DELIMITER).to));
  const known = tableWidthsFor(key(before)) ?? lastTableWidths(columns);
  if (!known || known.length !== columns) return;
  const padding = known[column].track - known[column].content;
  const next =
    edit === "deleteColumn"
      ? known.toSpliced(column, 1)
      : known.toSpliced(edit === "columnRight" ? column + 1 : column, 0, { track: NEW_COLUMN_WIDTH + padding, content: NEW_COLUMN_WIDTH });
  rememberTableWidths(key(after), next);
}

function moveCell(direction: 1 | -1): Command {
  return (view) => {
    const cursor = tableCursor(view.state);
    if (!cursor) return false;
    const spec = moveSpec(view.state, cursor, direction);
    view.dispatch({ ...spec, userEvent: "input", scrollIntoView: true });
    return true;
  };
}

export const nextTableCell = moveCell(1);
export const previousTableCell = moveCell(-1);

/** 光标此刻能不能做这件事：不在表格里、表头行上面加行、删表头、删最后一列都不行。 */
export function canEditTable(state: EditorState, edit: TableEdit): boolean {
  const cursor = tableCursor(state);
  return !!cursor && editSpec(state, cursor, edit) !== null;
}

export function editTable(edit: TableEdit): Command {
  return (view) => {
    const cursor = tableCursor(view.state);
    const spec = cursor && editSpec(view.state, cursor, edit);
    if (!cursor || !spec) return false;
    const transaction = view.state.update({ ...spec, userEvent: "input", scrollIntoView: true });
    if (edit === "columnLeft" || edit === "columnRight" || edit === "deleteColumn") carryWidths(view.state.doc, transaction.newDoc, cursor, edit);
    view.dispatch(transaction);
    return true;
  };
}
