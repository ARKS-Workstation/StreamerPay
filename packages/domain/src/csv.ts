/**
 * A CSV reader for imports (plan 11.1), to RFC 4180 as spreadsheets write it: commas, quoted
 * fields with commas, quotes ("") and line breaks inside, CRLF or LF, a byte-order mark, and a
 * last line with or without its line break. Each record keeps the line it starts on, so a
 * rejected row can be named; a file it cannot read names the line and the column (design 7.2).
 */

export interface CsvRecord {
  /** The 1-based line of the file the record starts on. */
  line: number;
  fields: string[];
}

export class CsvError extends Error {
  constructor(
    message: string,
    readonly line: number,
    /** The 1-based field of the record: 1 is the first column. */
    readonly column: number,
  ) {
    super(`Line ${line}, column ${column}: ${message}`);
    this.name = 'CsvError';
  }
}

export function parseCsv(text: string): CsvRecord[] {
  const source = text.startsWith('﻿') ? text.slice(1) : text;
  const records: CsvRecord[] = [];
  let fields: string[] = [];
  let field = '';
  let quoted = false;
  let fieldStarted = false;
  let line = 1;
  let recordLine = 1;
  let quoteLine = 1;
  let quoteColumn = 1;

  const endField = () => {
    fields.push(field);
    field = '';
    fieldStarted = false;
  };
  const endRecord = () => {
    endField();
    // A blank line is no record.
    if (!(fields.length === 1 && fields[0] === '')) records.push({ line: recordLine, fields });
    fields = [];
  };

  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        if (char === '\n') line += 1;
        field += char;
      }
      continue;
    }
    if (char === '"' && !fieldStarted && field === '') {
      quoted = true;
      fieldStarted = true;
      quoteLine = line;
      quoteColumn = fields.length + 1;
    } else if (char === '"') {
      throw new CsvError('a quote inside an unquoted field', line, fields.length + 1);
    } else if (char === ',') {
      endField();
    } else if (char === '\r' && source[i + 1] === '\n') {
      // Handled with the \n.
    } else if (char === '\n' || char === '\r') {
      endRecord();
      line += 1;
      recordLine = line;
    } else {
      field += char;
      fieldStarted = true;
    }
  }
  if (quoted) throw new CsvError('a quoted field never ends', quoteLine, quoteColumn);
  if (field !== '' || fieldStarted || fields.length > 0) endRecord();
  return records;
}

/**
 * One value for a spreadsheet, whoever wrote it. A sheet can split at semicolons and tabs as well as at
 * commas, whatever is in quotes for it, so somebody's name could put cells of its own under the
 * headings: none of those is part of a value here, nor is a line break. And a sheet runs what begins
 * like a formula, so such a value begins with an apostrophe instead.
 */
export const csvCell = (value: string): string => {
  const line = value.replace(/[;\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  const safe = /^[=+\-@]/.test(line) ? `'${line}` : line;
  return /[",]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};

/** What a file for spreadsheets begins with, so that they read it as UTF-8. */
export const CSV_MARK = '\uFEFF';

/** One line of such a file, of cells that are ready to be written. */
export const csvLine = (cells: readonly string[]): string => `${cells.join(',')}\r\n`;
