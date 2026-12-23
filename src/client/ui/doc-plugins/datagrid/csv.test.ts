import { parseCsv } from './csv';

describe('parseCsv', () => {
  it('splits records on LF and CRLF, and fields on commas', () => {
    expect(parseCsv('a,b\nc,d')).toEqual([['a', 'b'], ['c', 'd']]);
    expect(parseCsv('a,b\r\nc,d')).toEqual([['a', 'b'], ['c', 'd']]);
    expect(parseCsv('a\rb')).toEqual([['a'], ['b']]);
  });

  it('ends the last record at a final line break instead of adding an empty one', () => {
    expect(parseCsv('a,b\n')).toEqual([['a', 'b']]);
    expect(parseCsv('a,b\r\n')).toEqual([['a', 'b']]);
    expect(parseCsv('')).toEqual([]);
  });

  it('keeps empty fields, and a blank line as one empty field', () => {
    expect(parseCsv('a,,c\n,\n\nd')).toEqual([['a', '', 'c'], ['', ''], [''], ['d']]);
    expect(parseCsv('a,')).toEqual([['a', '']]);
  });

  it('reads commas, line breaks and doubled quotes inside quoted fields', () => {
    expect(parseCsv('"a, b","line\none","say ""hi"""\r\nx,"",y'))
      .toEqual([['a, b', 'line\none', 'say "hi"'], ['x', '', 'y']]);
    expect(parseCsv('"crlf\r\ninside"')).toEqual([['crlf\r\ninside']]);
  });

  it('drops a leading byte-order mark', () => {
    expect(parseCsv('\uFEFFName,Age\nAna,3')).toEqual([['Name', 'Age'], ['Ana', '3']]);
  });

  it('keeps a stray quote in an unquoted field as text, as spreadsheet apps do', () => {
    expect(parseCsv('5" pipe,x')).toEqual([['5" pipe', 'x']]);
  });
});
