/**
 * CSV reading and writing for the local normalization and qualification contracts.
 *
 * The reviewed Python processors speak CSV, so bounded campaign sourcing has to as well.
 * This is the one implementation of that, so no path parses the same files differently.
 */

export type CsvRow = Record<string, string>;

export class CsvError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = "CsvError";
  }
}

export function parseCsv(text: string): CsvRow[] {
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') { field += '"'; index += 1; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") { row.push(field); field = ""; }
    else if (char === "\n") { row.push(field.replace(/\r$/, "")); records.push(row); row = []; field = ""; }
    else field += char;
  }
  if (quoted) throw new CsvError("csv_invalid");
  if (field || row.length) { row.push(field.replace(/\r$/, "")); records.push(row); }
  const header = records.shift();
  if (!header || header.some((value) => !value)) throw new CsvError("csv_invalid");
  return records.filter((values) => values.some(Boolean)).map((values) => {
    if (values.length !== header.length) throw new CsvError("csv_invalid");
    return Object.fromEntries(header.map((key, index) => [key, values[index]]));
  });
}

export function toCsv(rows: CsvRow[]): string {
  if (rows.length === 0) throw new CsvError("csv_empty");
  const fields = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const cell = (value: string) => /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
  return `${[fields, ...rows.map((row) => fields.map((field) => row[field] ?? ""))]
    .map((values) => values.map(cell).join(",")).join("\n")}\n`;
}
