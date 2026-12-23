/**
 * CSV text → rows of fields, per RFC 4180: fields separated by commas, records
 * by CRLF or LF; a field in double quotes may hold commas, line breaks and `""`
 * for a quote. A leading byte-order mark is dropped, and a final line break
 * ends the last record rather than starting an empty one.
 *
 * Lenient where the RFC is strict, as spreadsheet apps are: a quote inside an
 * unquoted field is kept as text, and text after a closing quote is appended.
 */
export function parseCsv(text: string): string[][] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;
  const endField = () => { row.push(field); field = ''; };
  const endRow = () => { endField(); rows.push(row); row = []; };

  while (i < text.length) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false;
      } else {
        field += ch;
      }
      i++;
      continue;
    }
    if (ch === '"' && field === '') quoted = true;
    else if (ch === ',') endField();
    else if (ch === '\n') endRow();
    else if (ch === '\r') { endRow(); if (text[i + 1] === '\n') i++; }
    else field += ch;
    i++;
  }
  // The last record, unless the text ended on its line break (or was empty).
  if (field !== '' || row.length > 0 || quoted) endRow();
  return rows;
}
