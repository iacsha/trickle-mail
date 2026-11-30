// RFC 4180 CSV, enough of it: quoted fields, doubled quotes, commas and line
// breaks inside quotes, CRLF or LF, an optional BOM. The first row is the
// header, and its names become template placeholders.

export function parseCsv(text: string): { header: string[]; rows: Record<string, string>[] } {
  const src = text.replace(/^﻿/, "");
  const records: string[][] = [];
  let field = "";
  let record: string[] = [];
  let quoted = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field === "") quoted = true;
    else if (ch === ",") {
      record.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      record.push(field);
      field = "";
      if (record.some((f) => f !== "")) records.push(record);
      record = [];
    } else field += ch;
  }
  if (quoted) throw new Error("csv: a quoted field is never closed");
  record.push(field);
  if (record.some((f) => f !== "")) records.push(record);

  if (records.length === 0) throw new Error("csv: empty file");
  const header = records[0].map((h) => h.trim());
  const dupes = header.filter((h, i) => header.indexOf(h) !== i);
  if (dupes.length) throw new Error(`csv: duplicate column ${dupes[0]}`);
  const rows = records.slice(1).map((r, n) => {
    if (r.length > header.length) throw new Error(`csv: row ${n + 2} has ${r.length} fields, header has ${header.length}`);
    return Object.fromEntries(header.map((h, i) => [h, (r[i] ?? "").trim()]));
  });
  return { header, rows };
}

// Deliberately strict: plain dot-atom local part, ASCII domain. No quoted
// local parts, no comments, no brackets. Those are exactly the forms that mail
// address parsers have repeatedly mis-split into extra recipients, and nobody
// on a real list needs them.
const EMAIL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
export const isEmail = (s: string) => EMAIL.test(s);
