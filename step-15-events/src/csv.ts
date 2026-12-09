/** Reads CSV text (step 12): commas between cells, and "quotes" around a cell that holds a comma. */

/** One row, and the line of the file it starts on (the first line is 1). */
export type CsvRow = { line: number; cells: string[] };

/** The rows, without blank ones. Or undefined, when a quote is opened and never closed. */
export function parseCsv(input: string): CsvRow[] | undefined {
  // Excel may start a file with an invisible mark (a BOM), and Windows ends lines with \r\n.
  const text = input.replace(/^﻿/, "").replace(/\r\n?/g, "\n") + "\n";
  const rows: CsvRow[] = [];
  let cells: string[] = [];
  let cell = "";
  let quoted = false;
  let line = 1;
  let startLine = 1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\n") line++;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += '"'; // "" inside quotes means one "
        i++;
      } else quoted = false;
    } else if (c === '"' && cell.trim() === "") {
      cell = "";
      quoted = true;
    } else if (c === ",") {
      cells.push(cell.trim());
      cell = "";
    } else if (c === "\n") {
      cells.push(cell.trim());
      if (cells.some((value) => value !== "")) rows.push({ line: startLine, cells });
      cells = [];
      cell = "";
      startLine = line;
    } else cell += c;
  }
  return quoted ? undefined : rows;
}
