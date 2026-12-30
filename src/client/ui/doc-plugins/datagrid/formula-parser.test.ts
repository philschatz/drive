import { tokenizeA1 } from './formula-highlight';
import {
  tokenize,
  parseInternal,
  serialize,
  serializeA1,
  serializeR1C1,
  parseFormula,
  extractCellRefs,
  unboundNames,
  FormulaParseError,
} from './formula-parser';
import type { FormulaAST, FormulaNode, CellRef, RangeRef } from './formula-parser';

// ─── Tokenizer ───────────────────────────────────────────────────────────────

describe('tokenize', () => {
  it('tokenizes a simple number', () => {
    const tokens = tokenize('=42');
    expect(tokens.map(t => [t.type, t.value])).toEqual([
      ['NUMBER', '42'],
      ['EOF', ''],
    ]);
  });

  it('tokenizes a decimal number', () => {
    const tokens = tokenize('=3.14');
    expect(tokens[0]).toMatchObject({ type: 'NUMBER', value: '3.14' });
  });

  it('tokenizes a leading-dot number', () => {
    const tokens = tokenize('=.5');
    expect(tokens[0]).toMatchObject({ type: 'NUMBER', value: '.5' });
  });

  it('tokenizes scientific notation', () => {
    const tokens = tokenize('=1E2');
    expect(tokens[0]).toMatchObject({ type: 'NUMBER', value: '1E2' });
  });

  it('tokenizes scientific notation with sign', () => {
    const tokens = tokenize('=2.5e-3');
    expect(tokens[0]).toMatchObject({ type: 'NUMBER', value: '2.5e-3' });
  });

  it('tokenizes a string literal', () => {
    const tokens = tokenize('="hello"');
    expect(tokens[0]).toMatchObject({ type: 'STRING', value: 'hello' });
  });

  it('tokenizes a string with escaped quotes', () => {
    const tokens = tokenize('="say ""hi"""');
    expect(tokens[0]).toMatchObject({ type: 'STRING', value: 'say "hi"' });
  });

  it('tokenizes TRUE and FALSE as booleans', () => {
    expect(tokenize('=TRUE')[0]).toMatchObject({ type: 'BOOLEAN', value: 'TRUE' });
    expect(tokenize('=FALSE')[0]).toMatchObject({ type: 'BOOLEAN', value: 'FALSE' });
  });

  it('tokenizes a canonical cell ref with absolute ids', () => {
    const tokens = tokenize('={R{r0}C{c0}}');
    expect(tokens[0]).toMatchObject({ type: 'CELL_REF', value: '{R{r0}C{c0}}' });
  });

  it('tokenizes a canonical cell ref with relative ids', () => {
    const tokens = tokenize('={R[r0]C[c0]}');
    expect(tokens[0]).toMatchObject({ type: 'CELL_REF', value: '{R[r0]C[c0]}' });
  });

  it('tokenizes a canonical cell ref with mixed ids', () => {
    const tokens = tokenize('={R{r0}C[c0]}');
    expect(tokens[0]).toMatchObject({ type: 'CELL_REF', value: '{R{r0}C[c0]}' });
  });

  it('tokenizes a function name', () => {
    const tokens = tokenize('=SUM({R[r0]C[c0]})');
    expect(tokens[0]).toMatchObject({ type: 'FUNCTION_NAME', value: 'SUM' });
    expect(tokens[1]).toMatchObject({ type: 'LPAREN' });
  });

  it('tokenizes all arithmetic operators', () => {
    const tokens = tokenize('=1+2-3*4/5^6');
    const ops = tokens.filter(t => ['PLUS', 'MINUS', 'STAR', 'SLASH', 'CARET'].includes(t.type));
    expect(ops.map(t => t.type)).toEqual(['PLUS', 'MINUS', 'STAR', 'SLASH', 'CARET']);
  });

  it('tokenizes comparison operators', () => {
    expect(tokenize('={R[a]C[b]}<>{R[c]C[d]}')[1]).toMatchObject({ type: 'NEQ', value: '<>' });
    expect(tokenize('={R[a]C[b]}<={R[c]C[d]}')[1]).toMatchObject({ type: 'LTE', value: '<=' });
    expect(tokenize('={R[a]C[b]}>={R[c]C[d]}')[1]).toMatchObject({ type: 'GTE', value: '>=' });
    expect(tokenize('={R[a]C[b]}<{R[c]C[d]}')[1]).toMatchObject({ type: 'LT', value: '<' });
    expect(tokenize('={R[a]C[b]}>{R[c]C[d]}')[1]).toMatchObject({ type: 'GT', value: '>' });
    expect(tokenize('={R[a]C[b]}={R[c]C[d]}')[1]).toMatchObject({ type: 'EQ', value: '=' });
  });

  it('tokenizes ampersand', () => {
    expect(tokenize('="a"&"b"')[1]).toMatchObject({ type: 'AMP', value: '&' });
  });

  it('tokenizes range colon', () => {
    const tokens = tokenize('={R[a]C[b]}:{R[c]C[d]}');
    expect(tokens.map(t => t.type)).toEqual(['CELL_REF', 'COLON', 'CELL_REF', 'EOF']);
  });

  it('ignores whitespace', () => {
    const tokens = tokenize('= {R[a]C[b]} + {R[c]C[d]} ');
    expect(tokens.filter(t => t.type !== 'EOF').map(t => t.type)).toEqual(['CELL_REF', 'PLUS', 'CELL_REF']);
  });

  it('tokenizes error literals', () => {
    expect(tokenize('=#REF!')[0]).toMatchObject({ type: 'ERROR', value: '#REF!' });
    expect(tokenize('=#VALUE!')[0]).toMatchObject({ type: 'ERROR', value: '#VALUE!' });
    expect(tokenize('=#DIV/0!')[0]).toMatchObject({ type: 'ERROR', value: '#DIV/0!' });
    expect(tokenize('=#NAME?')[0]).toMatchObject({ type: 'ERROR', value: '#NAME?' });
    expect(tokenize('=#N/A')[0]).toMatchObject({ type: 'ERROR' });
  });

  it('tracks correct start/end offsets', () => {
    // ={R[a]C[b]}+{R[c]C[d]}
    // 0123456789...
    const tokens = tokenize('={R[a]C[b]}+{R[c]C[d]}');
    expect(tokens[0]).toMatchObject({ type: 'CELL_REF', start: 1, end: 11 });
    expect(tokens[1]).toMatchObject({ type: 'PLUS', start: 11, end: 12 });
    expect(tokens[2]).toMatchObject({ type: 'CELL_REF', start: 12, end: 22 });
  });

  it('throws on missing leading equals', () => {
    expect(() => tokenize('A1+B2')).toThrow(FormulaParseError);
  });

  it('throws on unexpected character', () => {
    expect(() => tokenize('={R[a]C[b]}~1')).toThrow(FormulaParseError);
  });

  it('throws on unterminated string', () => {
    expect(() => tokenize('="hello')).toThrow(FormulaParseError);
  });

  it('throws on bare A1-style ref (not canonical)', () => {
    expect(() => tokenize('=A1')).toThrow(FormulaParseError);
  });
});

// ─── Parser ──────────────────────────────────────────────────────────────────

describe('parse', () => {
  it('parses a number literal', () => {
    const ast = parseInternal('=42');
    expect(ast.body).toMatchObject({ type: 'number', value: 42, raw: '42' });
  });

  it('parses a negative number (unary minus)', () => {
    const ast = parseInternal('=-5');
    expect(ast.body).toMatchObject({
      type: 'unary', operator: '-',
      operand: { type: 'number', value: 5 },
    });
  });

  it('parses a string literal', () => {
    const ast = parseInternal('="hi"');
    expect(ast.body).toMatchObject({ type: 'string', value: 'hi' });
  });

  it('parses booleans', () => {
    expect(parseInternal('=TRUE').body).toMatchObject({ type: 'boolean', value: true });
    expect(parseInternal('=FALSE').body).toMatchObject({ type: 'boolean', value: false });
  });

  it('parses an error literal', () => {
    expect(parseInternal('=#REF!').body).toMatchObject({ type: 'error', errorType: '#REF!' });
  });

  it('parses a canonical cell ref with absolute ids', () => {
    const ast = parseInternal('={R{r0}C{c0}}');
    expect(ast.body).toMatchObject({
      type: 'cellRef',
      row: { id: 'r0', relative: false },
      col: { id: 'c0', relative: false },
    });
  });

  it('parses a canonical cell ref with relative ids', () => {
    const ast = parseInternal('={R[r0]C[c0]}');
    expect(ast.body).toMatchObject({
      type: 'cellRef',
      row: { id: 'r0', relative: true },
      col: { id: 'c0', relative: true },
    });
  });

  it('parses a canonical cell ref with mixed ids', () => {
    const ast = parseInternal('={R{r0}C[c1]}');
    expect(ast.body).toMatchObject({
      type: 'cellRef',
      row: { id: 'r0', relative: false },
      col: { id: 'c1', relative: true },
    });
  });

  it('parses a range', () => {
    const ast = parseInternal('={R[r0]C[c0]}:{R[r3]C[c3]}');
    expect(ast.body).toMatchObject({
      type: 'range',
      from: { type: 'cellRef', row: { id: 'r0', relative: true }, col: { id: 'c0', relative: true } },
      to: { type: 'cellRef', row: { id: 'r3', relative: true }, col: { id: 'c3', relative: true } },
    });
  });

  it('parses addition', () => {
    const ast = parseInternal('=1+2');
    expect(ast.body).toMatchObject({
      type: 'binary', operator: '+',
      left: { type: 'number', value: 1 },
      right: { type: 'number', value: 2 },
    });
  });

  it('respects multiplication over addition precedence', () => {
    const ast = parseInternal('=1+2*3');
    expect(ast.body).toMatchObject({
      type: 'binary', operator: '+',
      left: { type: 'number', value: 1 },
      right: { type: 'binary', operator: '*', left: { value: 2 }, right: { value: 3 } },
    });
  });

  it('respects parentheses', () => {
    const ast = parseInternal('=(1+2)*3');
    expect(ast.body).toMatchObject({
      type: 'binary', operator: '*',
      left: { type: 'paren', expr: { type: 'binary', operator: '+' } },
      right: { type: 'number', value: 3 },
    });
  });

  it('parses right-associative exponentiation', () => {
    const ast = parseInternal('=2^3^4');
    expect(ast.body).toMatchObject({
      type: 'binary', operator: '^',
      left: { type: 'number', value: 2 },
      right: { type: 'binary', operator: '^', left: { value: 3 }, right: { value: 4 } },
    });
  });

  it('parses string concatenation', () => {
    const ast = parseInternal('="a"&"b"');
    expect(ast.body).toMatchObject({ type: 'binary', operator: '&' });
  });

  it('parses comparison operators', () => {
    expect(parseInternal('={R[a]C[b]}>5').body).toMatchObject({ type: 'binary', operator: '>' });
    expect(parseInternal('={R[a]C[b]}<>5').body).toMatchObject({ type: 'binary', operator: '<>' });
    expect(parseInternal('={R[a]C[b]}<=5').body).toMatchObject({ type: 'binary', operator: '<=' });
  });

  it('parses a function with no args', () => {
    const ast = parseInternal('=NOW()');
    expect(ast.body).toMatchObject({ type: 'function', name: 'NOW', args: [] });
  });

  it('parses a function with one arg', () => {
    const ast = parseInternal('=ABS(-1)');
    expect(ast.body).toMatchObject({
      type: 'function', name: 'ABS',
      args: [{ type: 'unary', operator: '-', operand: { type: 'number', value: 1 } }],
    });
  });

  it('parses a function with multiple args', () => {
    const ast = parseInternal('=IF({R[a]C[b]}>0,{R[a]C[b]},0)');
    const fn = ast.body as any;
    expect(fn.type).toBe('function');
    expect(fn.name).toBe('IF');
    expect(fn.args).toHaveLength(3);
  });

  it('parses nested functions', () => {
    const ast = parseInternal('=SUM({R[a]C[b]},MAX({R[c]C[d]},{R[e]C[f]}))');
    const fn = ast.body as any;
    expect(fn.args[1].type).toBe('function');
    expect(fn.args[1].name).toBe('MAX');
  });

  it('parses a function with a range arg', () => {
    const ast = parseInternal('=SUM({R[a]C[b]}:{R[c]C[d]})');
    const fn = ast.body as any;
    expect(fn.args[0].type).toBe('range');
  });

  it('parses error + arithmetic', () => {
    const ast = parseInternal('=#REF!+1');
    expect(ast.body).toMatchObject({
      type: 'binary', operator: '+',
      left: { type: 'error', errorType: '#REF!' },
      right: { type: 'number', value: 1 },
    });
  });

  it('parses cell ref in expressions', () => {
    const ast = parseInternal('={R[r0]C[c0]}+{R[r1]C[c1]}');
    expect(ast.body).toMatchObject({
      type: 'binary', operator: '+',
      left: { type: 'cellRef' },
      right: { type: 'cellRef' },
    });
  });

  it('parses cell ref as function argument', () => {
    const ast = parseInternal('=SUM({R[r0]C[c0]}:{R[r3]C[c0]})');
    const fn = ast.body as any;
    expect(fn.type).toBe('function');
    expect(fn.args[0].type).toBe('range');
    expect(fn.args[0].from.type).toBe('cellRef');
  });

  it('throws on empty formula', () => {
    expect(() => parseInternal('=')).toThrow(FormulaParseError);
  });

  it('throws on missing operand', () => {
    expect(() => parseInternal('=1+')).toThrow(FormulaParseError);
  });

  it('throws on unclosed paren', () => {
    expect(() => parseInternal('=(1+2')).toThrow(FormulaParseError);
  });

  it('throws on extra tokens after expression', () => {
    expect(() => parseInternal('=1 2')).toThrow(FormulaParseError);
  });

  it('parses double unary as valid', () => {
    const ast = parseInternal('=1++2');
    expect(ast.body).toMatchObject({
      type: 'binary', operator: '+',
      left: { type: 'number', value: 1 },
      right: { type: 'unary', operator: '+', operand: { type: 'number', value: 2 } },
    });
  });
});

// ─── Serializer (internal round-trips) ───────────────────────────────────────

describe('serialize', () => {
  const roundTrips = [
    '={R{r0}C{c0}}',
    '={R[r0]C[c0]}',
    '={R{r0}C[c0]}',
    '={R[r0]C{c0}}',
    '=42',
    '=3.14',
    '="hello"',
    '=TRUE',
    '=FALSE',
    '=#REF!',
    '={R[a]C[b]}+{R[c]C[d]}',
    '=1+2*3',
    '=(1+2)*3',
    '=2^3^4',
    '="a"&"b"',
    '={R[a]C[b]}<>{R[c]C[d]}',
    '={R[a]C[b]}<=5',
    '=SUM({R[a]C[b]}:{R[c]C[d]})',
    '=IF({R[a]C[b]}>0,{R[a]C[b]},0)',
    '=NOW()',
    '=-5',
    '=SUM({R[a]C[b]},MAX({R[c]C[d]},{R[e]C[f]}))',
    '={R[a]C[b]}:{R[c]C[d]}',
    '={R{abc123}C{def456}}',
  ];

  it.each(roundTrips)('round-trips %s', (formula) => {
    expect(serialize(parseInternal(formula))).toBe(formula);
  });

  it('round-trips string with escaped quotes', () => {
    expect(serialize(parseInternal('="say ""hi"""'))).toBe('="say ""hi"""');
  });
});

// ─── parseFormula (A1 → canonical) ──────────────────────────────────────────

describe('parseFormula', () => {
  const rowIds = ['r0', 'r1', 'r2', 'r3'];
  const colIds = ['c0', 'c1', 'c2', 'c3'];
  const lookupRow = (idx: number) => rowIds[idx] ?? `?row${idx}`;
  const lookupCol = (idx: number) => colIds[idx] ?? `?col${idx}`;

  describe('from A1 format', () => {
    it('converts relative A1 ref', () => {
      // A1 at cell (1,1) → row 0 col 0 → relative ids r0, c0
      const ast = parseFormula('=A1', 1, 1, lookupRow, lookupCol);
      expect(ast.body).toMatchObject({
        type: 'cellRef',
        row: { id: 'r0', relative: true },
        col: { id: 'c0', relative: true },
      });
    });

    it('converts absolute A1 ref', () => {
      const ast = parseFormula('=$A$1', 2, 2, lookupRow, lookupCol);
      expect(ast.body).toMatchObject({
        type: 'cellRef',
        row: { id: 'r0', relative: false },
        col: { id: 'c0', relative: false },
      });
    });

    it('converts mixed A1 refs', () => {
      const r1 = parseFormula('=$A1', 1, 1, lookupRow, lookupCol).body as CellRef;
      expect(r1.col.relative).toBe(false); // $A = absolute col
      expect(r1.row.relative).toBe(true);  // 1 = relative row

      const r2 = parseFormula('=A$1', 1, 1, lookupRow, lookupCol).body as CellRef;
      expect(r2.col.relative).toBe(true);  // A = relative col
      expect(r2.row.relative).toBe(false); // $1 = absolute row
    });

    it('converts multiple A1 refs in expression', () => {
      const ast = parseFormula('=A1+B2', 0, 0, lookupRow, lookupCol);
      expect(ast.body).toMatchObject({
        type: 'binary', operator: '+',
        left: { type: 'cellRef', row: { id: 'r0' }, col: { id: 'c0' } },
        right: { type: 'cellRef', row: { id: 'r1' }, col: { id: 'c1' } },
      });
    });

    it('preserves strings', () => {
      const ast = parseFormula('="A1"', 0, 0, lookupRow, lookupCol);
      expect(ast.body).toMatchObject({ type: 'string', value: 'A1' });
    });

    it('handles SUM with range', () => {
      const ast = parseFormula('=SUM(A1:A4)', 0, 0, lookupRow, lookupCol);
      const fn = ast.body as any;
      expect(fn.type).toBe('function');
      expect(fn.args[0].type).toBe('range');
      expect(fn.args[0].from).toMatchObject({ type: 'cellRef', row: { id: 'r0' }, col: { id: 'c0' } });
      expect(fn.args[0].to).toMatchObject({ type: 'cellRef', row: { id: 'r3' }, col: { id: 'c0' } });
    });

    it('does not treat scientific notation as cell ref', () => {
      const ast = parseFormula('=1E2', 0, 0, lookupRow, lookupCol);
      expect(ast.body).toMatchObject({ type: 'number', value: 100 });
    });

    it('handles lowercase A1 refs', () => {
      const ast = parseFormula('=a1*2', 0, 0, lookupRow, lookupCol);
      expect(ast.body).toMatchObject({
        type: 'binary', operator: '*',
        left: { type: 'cellRef', row: { id: 'r0' }, col: { id: 'c0' } },
        right: { type: 'number', value: 2 },
      });
    });

    it('handles mixed-case A1 refs', () => {
      const ast = parseFormula('=sum(a1:B4)', 0, 0, lookupRow, lookupCol);
      const fn = ast.body as any;
      expect(fn.type).toBe('function');
      expect(fn.name).toBe('SUM');
      expect(fn.args[0].type).toBe('range');
    });
  });

  describe('from R1C1 format', () => {
    it('converts absolute R1C1 ref (1-based)', () => {
      // R1C1 = row 0, col 0 (absolute)
      const ast = parseFormula('=R1C1', 2, 2, lookupRow, lookupCol);
      expect(ast.body).toMatchObject({
        type: 'cellRef',
        row: { id: 'r0', relative: false },
        col: { id: 'c0', relative: false },
      });
    });

    it('converts relative R1C1 ref', () => {
      // R[0]C[0] at cell (1,1) → row 1, col 1
      const ast = parseFormula('=R[0]C[0]', 1, 1, lookupRow, lookupCol);
      expect(ast.body).toMatchObject({
        type: 'cellRef',
        row: { id: 'r1', relative: true },
        col: { id: 'c1', relative: true },
      });
    });

    it('converts relative R1C1 ref with negative offset', () => {
      const ast = parseFormula('=R[-1]C[-1]', 1, 1, lookupRow, lookupCol);
      expect(ast.body).toMatchObject({
        type: 'cellRef',
        row: { id: 'r0', relative: true },
        col: { id: 'c0', relative: true },
      });
    });

    it('converts mixed R1C1 ref', () => {
      // R1C[0] at cell (1,1) → absolute row 0, relative col 1
      const ast = parseFormula('=R1C[0]', 1, 1, lookupRow, lookupCol);
      expect(ast.body).toMatchObject({
        type: 'cellRef',
        row: { id: 'r0', relative: false },
        col: { id: 'c1', relative: true },
      });
    });

    it('converts R1C1 in expression', () => {
      const ast = parseFormula('=R[0]C[0]+R[1]C[1]', 0, 0, lookupRow, lookupCol);
      expect(ast.body).toMatchObject({
        type: 'binary', operator: '+',
        left: { type: 'cellRef', row: { id: 'r0' }, col: { id: 'c0' } },
        right: { type: 'cellRef', row: { id: 'r1' }, col: { id: 'c1' } },
      });
    });

    it('handles bare R (current row) in R1C1 — LibreOffice style RC[-1]', () => {
      // RC[-1] at cell (1, 2) → same row (1), col 2-1=1
      const ast = parseFormula('=RC[-1]', 1, 2, lookupRow, lookupCol);
      expect(ast.body).toMatchObject({
        type: 'cellRef',
        row: { id: 'r1', relative: true },
        col: { id: 'c1', relative: true },
      });
    });

    it('handles bare C (current col) in R1C1 — LibreOffice style R[-1]C', () => {
      // R[-1]C at cell (2, 1) → row 2-1=1, same col (1)
      const ast = parseFormula('=R[-1]C', 2, 1, lookupRow, lookupCol);
      expect(ast.body).toMatchObject({
        type: 'cellRef',
        row: { id: 'r1', relative: true },
        col: { id: 'c1', relative: true },
      });
    });

    it('handles bare RC (current cell) in R1C1', () => {
      // RC at cell (1, 1) → row 1, col 1
      const ast = parseFormula('=RC', 1, 1, lookupRow, lookupCol);
      expect(ast.body).toMatchObject({
        type: 'cellRef',
        row: { id: 'r1', relative: true },
        col: { id: 'c1', relative: true },
      });
    });
  });

  describe('from canonical format', () => {
    it('passes through canonical refs unchanged', () => {
      const ast = parseFormula('={R{r0}C{c0}}', 0, 0, lookupRow, lookupCol);
      expect(ast.body).toMatchObject({
        type: 'cellRef',
        row: { id: 'r0', relative: false },
        col: { id: 'c0', relative: false },
      });
    });

    it('passes through canonical relative refs', () => {
      const ast = parseFormula('={R[r0]C[c0]}', 0, 0, lookupRow, lookupCol);
      expect(ast.body).toMatchObject({
        type: 'cellRef',
        row: { id: 'r0', relative: true },
        col: { id: 'c0', relative: true },
      });
    });
  });

  describe('cross-sheet references', () => {
    const sheetRowIds = ['sr0', 'sr1', 'sr2', 'sr3', 'sr4', 'sr5', 'sr6'];
    const sheetColIds = ['sc0', 'sc1', 'sc2', 'sc3', 'sc4', 'sc5', 'sc6', 'sc7', 'sc8', 'sc9', 'sc10', 'sc11', 'sc12'];
    const lookupSheetId = (name: string) => name === 'Joint Transactions' ? 'jt-id' : undefined;
    const lookupSheetRowColIds = (id: string) =>
      id === 'jt-id' ? {
        rowId: (idx: number) => sheetRowIds[idx] ?? `?row${idx}`,
        colId: (idx: number) => sheetColIds[idx] ?? `?col${idx}`,
      } : undefined;

    it('parses quoted sheet name with cell range', () => {
      const ast = parseFormula(
        "=SUM('Joint Transactions'!E$2:E4)",
        0, 0, lookupRow, lookupCol, lookupSheetId, lookupSheetRowColIds,
      );
      expect(ast.body).toMatchObject({ type: 'function', name: 'SUM' });
    });

    it('fails when lookupSheetId is not provided for quoted sheet refs', () => {
      // Without lookupSheetId, the single-quote is not recognized as a sheet prefix
      expect(() => parseFormula(
        "='Sheet1'!A1",
        0, 0, lookupRow, lookupCol,
        // no lookupSheetId
      )).toThrow();
    });

    it('parses SUMIFS with mixed absolute/relative cross-sheet ranges and string args', () => {
      const ast = parseFormula(
        "=-SUMIFS('Joint Transactions'!E$2:E7,'Joint Transactions'!M$2:M7,\"<>IGNORED\",'Joint Transactions'!E$2:E7,\"< 0\",'Joint Transactions'!B$2:B7,\">=\"&H2,'Joint Transactions'!B$2:B7,\"<=\"&I2)",
        1, 7, lookupRow, lookupCol, lookupSheetId, lookupSheetRowColIds,
      );
      expect(ast.body).toMatchObject({ type: 'unary', operator: '-' });
    });

    it('parses quoted cross-sheet ref when sheet is NOT found (emits #REF!)', () => {
      const noSheet = (_name: string) => undefined;
      const ast = parseFormula(
        "=SUM('Unknown Sheet'!A1:B2)",
        0, 0, lookupRow, lookupCol, noSheet,
      );
      // Should produce SUM(#REF!) since the sheet isn't found
      expect(ast.body).toMatchObject({ type: 'function', name: 'SUM' });
    });

    it('parses SUMIFS with $row on both range endpoints', () => {
      const ast = parseFormula(
        "=-SUMIFS('Joint Transactions'!E$2:E$7,'Joint Transactions'!M$2:M$7,\"<>IGNORED\",'Joint Transactions'!E$2:E$7,\"< 0\",'Joint Transactions'!B$2:B$7,\">=\"&H2,'Joint Transactions'!B$2:B$7,\"<=\"&I2)",
        1, 7, lookupRow, lookupCol, lookupSheetId, lookupSheetRowColIds,
      );
      expect(ast.body).toMatchObject({ type: 'unary', operator: '-' });
      const fn = (ast.body as any).operand;
      expect(fn).toMatchObject({ type: 'function', name: 'SUMIFS' });
    });

    it('parses cross-sheet SUMIFS without lookupSheetRowColIds (falls back to local IDs)', () => {
      const ast = parseFormula(
        "=-SUMIFS('Joint Transactions'!E$2:E$7,'Joint Transactions'!M$2:M$7,\"<>IGNORED\",'Joint Transactions'!E$2:E$7,\"< 0\",'Joint Transactions'!B$2:B$7,\">=\"&H2,'Joint Transactions'!B$2:B$7,\"<=\"&I2)",
        1, 7, lookupRow, lookupCol, lookupSheetId,
      );
      expect(ast.body).toMatchObject({ type: 'unary', operator: '-' });
    });

    // The importer creates every row/column a formula names, so a name read as a
    // column (PASTMONTH = column 3,355,378,084,976) made it mint ids for minutes
    // and send a 242 MB change.
    it('reads an unquoted reference to a missing sheet as #REF!, not as a column', () => {
      const asked: number[] = [];
      const ast = parseFormula(
        '=TEXT(PastMonth2!$H$1,"mmm")&Gone!A1:B2',
        0, 0, lookupRow, (idx) => { asked.push(idx); return lookupCol(idx); }, lookupSheetId,
      );
      expect(asked).toEqual([]);
      expect(serialize(ast)).toBe('=TEXT(#REF!,"mmm")&#REF!');
    });

    it('never reads a name as a cell reference', () => {
      const asked: number[] = [];
      const col = (idx: number) => { asked.push(idx); return lookupCol(idx); };
      // A named range, a column past ZZZ, and a reference hiding inside a name.
      for (const f of ['=SUM(Total2024)', '=ABCD1', '=PARC2+1']) {
        expect(() => parseFormula(f, 0, 0, lookupRow, col, lookupSheetId)).toThrow(FormulaParseError);
      }
      expect(serialize(parseFormula('=Data_A1', 0, 0, lookupRow, col, lookupSheetId))).toBe('=Data_A1');
      expect(asked).toEqual([]);
    });

    it('parses cross-sheet SUMIFS when sheet is not found (emits #REF!)', () => {
      const noSheet = (_name: string) => undefined;
      const ast = parseFormula(
        "=-SUMIFS('Joint Transactions'!E$2:E$7,'Joint Transactions'!M$2:M$7,\"<>IGNORED\",'Joint Transactions'!E$2:E$7,\"< 0\",'Joint Transactions'!B$2:B$7,\">=\"&H2,'Joint Transactions'!B$2:B$7,\"<=\"&I2)",
        1, 7, lookupRow, lookupCol, noSheet,
      );
      expect(ast.body).toMatchObject({ type: 'unary', operator: '-' });
    });

    it('canonical output round-trips through parseInternal for cross-sheet SUMIFS', () => {
      const ast = parseFormula(
        "=-SUMIFS('Joint Transactions'!E$2:E$7,'Joint Transactions'!M$2:M$7,\"<>IGNORED\",'Joint Transactions'!E$2:E$7,\"< 0\",'Joint Transactions'!B$2:B$7,\">=\"&H2,'Joint Transactions'!B$2:B$7,\"<=\"&I2)",
        1, 7, lookupRow, lookupCol, lookupSheetId, lookupSheetRowColIds,
      );
      const canonical = serialize(ast);
      const ast2 = parseInternal(canonical);
      expect(ast2.body).toMatchObject({ type: 'unary', operator: '-' });
    });

    it('parseInternal handles #REF!:cellref range (degraded cross-sheet ref)', () => {
      // This pattern occurs when a stored formula has #REF! as a range endpoint
      const ast = parseInternal('=SUM(#REF!:{R{r0}C{c0}})');
      expect(ast.body).toMatchObject({ type: 'function', name: 'SUM' });
    });

    it('parseInternal handles cellref:#REF! range', () => {
      const ast = parseInternal('=SUM({R{r0}C{c0}}:#REF!)');
      expect(ast.body).toMatchObject({ type: 'function', name: 'SUM' });
    });

    it('parseInternal handles #REF!:#REF! range', () => {
      const ast = parseInternal('=SUM(#REF!:#REF!)');
      expect(ast.body).toMatchObject({ type: 'function', name: 'SUM' });
    });

    it('parses SUMIFS with multiple quoted cross-sheet ranges', () => {
      const ast = parseFormula(
        '=-SUMIFS(\'Sample Sheet\'!E$2:E7,\'Sample Sheet\'!M$2:M7,"<>IGNORED",\'Sample Sheet\'!E$2:E7,"< 0",\'Sample Sheet\'!B$2:B7,">="&H2,\'Sample Sheet\'!B$2:B7,"<="&I2)',
        0, 0, lookupRow, lookupCol, lookupSheetId, lookupSheetRowColIds,
      );
      // Should parse as unary minus of SUMIFS function call
      expect(ast.body).toMatchObject({ type: 'unary', operator: '-' });
      const fn = (ast.body as any).operand;
      expect(fn).toMatchObject({ type: 'function', name: 'SUMIFS' });
    });
  });

  describe('open-ended and partial ranges', () => {
    it('keeps B2:B open-ended: it ends at the column, not at the row that is last today', () => {
      const ast = parseFormula('=SUM(B2:B)', 0, 0, lookupRow, lookupCol);
      const fn = ast.body as any;
      expect(fn.type).toBe('function');
      expect(fn.args[0]).toMatchObject({
        type: 'range',
        from: { type: 'cellRef', row: { id: 'r1', relative: true }, col: { id: 'c1', relative: true } },
        to: { type: 'cellRef', row: { id: '*' }, col: { id: 'c1', relative: true } },
      });
      expect(serialize(ast)).toBe('=SUM({R[r1]C[c1]}:{C[c1]})');
    });

    it('resolves B:B4 to B1:B4 (missing start row = row 1)', () => {
      const ast = parseFormula('=SUM(B:B4)', 0, 0, lookupRow, lookupCol);
      const fn = ast.body as any;
      expect(fn.type).toBe('function');
      expect(fn.args[0]).toMatchObject({
        type: 'range',
        from: { type: 'cellRef', row: { id: 'r0' }, col: { id: 'c1' } },
        to: { type: 'cellRef', row: { id: 'r3' }, col: { id: 'c1' } },
      });
    });

    it('keeps $B2:$B open-ended with an absolute column', () => {
      const ast = parseFormula('=SUM($B2:$B)', 0, 0, lookupRow, lookupCol);
      const fn = ast.body as any;
      expect(fn.args[0]).toMatchObject({
        type: 'range',
        from: { type: 'cellRef', row: { id: 'r1' }, col: { id: 'c1', relative: false } },
        to: { type: 'cellRef', row: { id: '*' }, col: { id: 'c1', relative: false } },
      });
    });

    describe('on another sheet', () => {
      const sheetIds = ['sr0', 'sr1', 'sr2', 'sr3', 'sr4'];
      const sheetCols = ['sc0', 'sc1', 'sc2', 'sc3'];
      const sheetIdLookup = (name: string) => (name === 'Sheet1' || name === 'Sheet 1') ? 's1' : undefined;
      const sheetRowColLookup = (id: string) =>
        id === 's1' ? { rowId: (i: number) => sheetIds[i] ?? `?row${i}`, colId: (i: number) => sheetCols[i] ?? `?col${i}` } : undefined;

      it.each([
        ["=SUM('Sheet 1'!B2:B)", '=SUM({R[sr1]C[sc1]S{s1}}:{C[sc1]S{s1}})'],
        ['=SUM(Sheet1!B2:B)', '=SUM({R[sr1]C[sc1]S{s1}}:{C[sc1]S{s1}})'],
        ["=SUM('Sheet 1'!$A$2:$A)", '=SUM({R{sr1}C{sc0}S{s1}}:{C{sc0}S{s1}})'],
      ])('keeps %s open-ended', (typed, stored) => {
        const ast = parseFormula(typed, 0, 0, lookupRow, lookupCol, sheetIdLookup, sheetRowColLookup);
        expect(serialize(ast)).toBe(stored);
      });

      it('resolves quoted cross-sheet partial range: Sheet!B:B5', () => {
        const ast = parseFormula("=SUM('Sheet1'!B:B5)", 0, 0, lookupRow, lookupCol, sheetIdLookup, sheetRowColLookup);
        const fn = ast.body as any;
        expect(fn.type).toBe('function');
        const range = fn.args[0];
        expect(range.type).toBe('range');
        expect(range.from.sheet).toMatchObject({ id: 's1' });
        expect(range.from.row.id).toBe('sr0');
        expect(range.to.row.id).toBe('sr4');
      });
    });

    it('keeps A1:A open-ended on a single-row sheet', () => {
      const ast = parseFormula('=SUM(A1:A)', 0, 0, (i) => ['r0'][i] ?? `?row${i}`, lookupCol);
      expect(serialize(ast)).toBe('=SUM({R[r0]C[c0]}:{C[c0]})');
    });
  });

  // Fill and paste carry a formula as R1C1 text. A whole column there is `C1` or
  // `C[-2]`, a whole row `R1` or `R[1]`: the absolute forms are also A1 cells, so
  // they are read as R1C1 only when the caller says the text is R1C1.
  describe('whole columns and rows in R1C1', () => {
    it('reads the relative forms in any notation', () => {
      // At D2 (row 1, col 3): C[-2] is column B, R[1] is row 3.
      expect(serialize(parseFormula('=SUM(C[-2]:C[-2])', 1, 3, lookupRow, lookupCol))).toBe('=SUM({C[c1]}:{C[c1]})');
      expect(serialize(parseFormula('=SUM(R[1]:R[1])', 1, 3, lookupRow, lookupCol))).toBe('=SUM({R[r2]}:{R[r2]})');
      expect(serialize(parseFormula('=SUM(R[1]C[-2]:C[-2])', 1, 3, lookupRow, lookupCol))).toBe('=SUM({R[r2]C[c1]}:{C[c1]})');
    });

    it('reads an R1C1 cell followed by an absolute column as an open-ended range in any notation', () => {
      // `R2C1` can only be R1C1, so the `C1` after its colon is a column too.
      expect(serialize(parseFormula('=SUM(R2C1:C1)', 0, 0, lookupRow, lookupCol))).toBe('=SUM({R{r1}C{c0}}:{C{c0}})');
    });

    it('reads C1:C1 and R1:R1 as A1 cells unless told the text is R1C1', () => {
      expect(serialize(parseFormula('=SUM(C1:C1)', 0, 0, lookupRow, lookupCol))).toBe('=SUM({R[r0]C[c2]}:{R[r0]C[c2]})');
      expect(serialize(parseFormula('=SUM(C1:C1)', 0, 0, lookupRow, lookupCol, undefined, undefined, 'r1c1'))).toBe('=SUM({C{c0}}:{C{c0}})');
      expect(serialize(parseFormula('=SUM(C1:C3)', 0, 0, lookupRow, lookupCol, undefined, undefined, 'r1c1'))).toBe('=SUM({C{c0}}:{C{c2}})');
      expect(serialize(parseFormula('=SUM(R1:R1)', 0, 0, lookupRow, lookupCol, undefined, undefined, 'r1c1'))).toBe('=SUM({R{r0}}:{R{r0}})');
    });

    it('reads a lone C1 as the whole column when told the text is R1C1', () => {
      expect(serialize(parseFormula('=SUM(C2)', 0, 0, lookupRow, lookupCol, undefined, undefined, 'r1c1'))).toBe('=SUM({C{c1}}:{C{c1}})');
    });

    it('still reads cells, A1 references and function names when told the text is R1C1', () => {
      const r1c1 = (f: string) => serialize(parseFormula(f, 1, 1, lookupRow, lookupCol, undefined, undefined, 'r1c1'));
      expect(r1c1('=R1C1+RC[1]')).toBe('={R{r0}C{c0}}+{R[r1]C[c2]}');
      expect(r1c1('=A1+B2')).toBe('={R[r0]C[c0]}+{R[r1]C[c1]}');
      expect(r1c1('=COUNT(R1C1)+CHAR(65)+ROUND(1.5,0)+ROW()+COLUMN()')).toBe('=COUNT({R{r0}C{c0}})+CHAR(65)+ROUND(1.5,0)+ROW()+COLUMN()');
    });

    describe('on another sheet', () => {
      const sheetIds = ['sr0', 'sr1', 'sr2', 'sr3'];
      const sheetCols = ['sc0', 'sc1', 'sc2', 'sc3'];
      const sheetIdLookup = (name: string) => (name === 'Data' || name === 'My Data') ? 's1' : undefined;
      const sheetRowColLookup = (id: string) =>
        id === 's1' ? { rowId: (i: number) => sheetIds[i] ?? `?row${i}`, colId: (i: number) => sheetCols[i] ?? `?col${i}` } : undefined;
      const r1c1 = (f: string) => serialize(parseFormula(f, 1, 3, lookupRow, lookupCol, sheetIdLookup, sheetRowColLookup, 'r1c1'));

      it.each([
        ['=SUM(Data!C1:C1)', '=SUM({C{sc0}S{s1}}:{C{sc0}S{s1}})'],
        ["=SUM('My Data'!C1:C1)", '=SUM({C{sc0}S{s1}}:{C{sc0}S{s1}})'],
        ['=SUM(Data!C[-2]:C[-2])', '=SUM({C[sc1]S{s1}}:{C[sc1]S{s1}})'],
        ["=SUM('My Data'!R2C1:C1)", '=SUM({R{sr1}C{sc0}S{s1}}:{C{sc0}S{s1}})'],
        ['=SUM(Data!R[1]C[-2]:C[-2])', '=SUM({R[sr2]C[sc1]S{s1}}:{C[sc1]S{s1}})'],
        ['=SUM(Data!R1:R1)', '=SUM({R{sr0}S{s1}}:{R{sr0}S{s1}})'],
      ])('reads %s', (text, stored) => {
        expect(r1c1(text)).toBe(stored);
      });
    });
  });

  describe('references already in the stored form', () => {
    it.each([
      '=COUNTIF({C{c1}}:{C{c1}},{R[r1]C[c1]})>1',
      '=SUM({C[c2]}:{C[c2]})',
      '=SUM({R{r2}C{c1}}:{C{c1}})',
      '=SUM({R{r1}}:{R{r1}})',
      '=SUM({C{c1}S{s9}}:{C{c1}S{s9}})',
    ])('passes %s through unchanged', (stored) => {
      expect(serialize(parseFormula(stored, 0, 3, lookupRow, lookupCol))).toBe(stored);
      expect(serialize(parseFormula(stored, 0, 3, lookupRow, lookupCol, undefined, undefined, 'r1c1'))).toBe(stored);
    });
  });
});

// ─── serializeA1 ─────────────────────────────────────────────────────────────

describe('serializeA1', () => {
  const rowIds = ['r0', 'r1', 'r2', 'r3'];
  const colIds = ['c0', 'c1', 'c2', 'c3'];
  const idToRowIndex = (id: string) => { const i = rowIds.indexOf(id); return i === -1 ? undefined : i; };
  const idToColIndex = (id: string) => { const i = colIds.indexOf(id); return i === -1 ? undefined : i; };

  it('serializes absolute ref as $A$1', () => {
    const ast = parseInternal('={R{r0}C{c0}}');
    expect(serializeA1(ast, 0, 0, idToRowIndex, idToColIndex)).toBe('=$A$1');
  });

  it('serializes relative ref as A1', () => {
    const ast = parseInternal('={R[r0]C[c0]}');
    expect(serializeA1(ast, 0, 0, idToRowIndex, idToColIndex)).toBe('=A1');
  });

  it('serializes mixed ref', () => {
    const ast = parseInternal('={R{r0}C[c0]}');
    expect(serializeA1(ast, 0, 0, idToRowIndex, idToColIndex)).toBe('=A$1');
  });

  it('serializes expression with refs', () => {
    const ast = parseInternal('={R[r0]C[c0]}+{R{r1}C{c1}}');
    expect(serializeA1(ast, 0, 0, idToRowIndex, idToColIndex)).toBe('=A1+$B$2');
  });

  it('returns #REF! for unknown row id', () => {
    const ast = parseInternal('={R{gone}C{c0}}');
    expect(serializeA1(ast, 0, 0, idToRowIndex, idToColIndex)).toBe('=#REF!');
  });

  it('returns #REF! for unknown col id', () => {
    const ast = parseInternal('={R{r0}C{gone}}');
    expect(serializeA1(ast, 0, 0, idToRowIndex, idToColIndex)).toBe('=#REF!');
  });

  it('serializes range', () => {
    const ast = parseInternal('={R[r0]C[c0]}:{R[r3]C[c3]}');
    expect(serializeA1(ast, 0, 0, idToRowIndex, idToColIndex)).toBe('=A1:D4');
  });

  it('serializes function with range', () => {
    const ast = parseInternal('=SUM({R[r0]C[c0]}:{R[r3]C[c0]})');
    expect(serializeA1(ast, 0, 0, idToRowIndex, idToColIndex)).toBe('=SUM(A1:A4)');
  });

  describe('whole columns, whole rows and open-ended ranges', () => {
    /** As shown to the user. */
    const shown = (stored: string) => serializeA1(parseInternal(stored), 0, 0, idToRowIndex, idToColIndex);
    /** As sent to HyperFormula, which needs a concrete rectangle: the sheet is 4 × 4. */
    const expanded = (stored: string) => serializeA1(parseInternal(stored), 0, 0, idToRowIndex, idToColIndex, undefined, undefined, 4, 4);

    it('shows them as typed', () => {
      expect(shown('=SUM({C[c1]}:{C[c1]})')).toBe('=SUM(B:B)');
      expect(shown('=SUM({C{c0}}:{C{c2}})')).toBe('=SUM($A:$C)');
      expect(shown('=SUM({R{r0}}:{R{r0}})')).toBe('=SUM($1:$1)');
      expect(shown('=SUM({R[r1]C[c1]}:{C[c1]})')).toBe('=SUM(B2:B)');
    });

    it('expands a whole column from row 1 to the last row', () => {
      expect(expanded('=SUM({C[c1]}:{C[c1]})')).toBe('=SUM(B$1:B$4)');
      expect(expanded('=SUM({C{c1}}:{C{c1}})')).toBe('=SUM($B$1:$B$4)');
    });

    it('expands several whole columns', () => {
      expect(expanded('=SUM({C{c0}}:{C{c2}})')).toBe('=SUM($A$1:$C$4)');
    });

    it('expands a whole row from column A to the last column', () => {
      expect(expanded('=SUM({R{r0}}:{R{r0}})')).toBe('=SUM($A$1:$D$1)');
      expect(expanded('=SUM({R[r1]}:{R[r2]})')).toBe('=SUM($A2:$D3)');
    });

    it('ends an open-ended range at the last row', () => {
      expect(expanded('=SUM({R[r1]C[c1]}:{C[c1]})')).toBe('=SUM(B2:B$4)');
    });

    it('sizes a range on another sheet by that sheet', () => {
      const other = ['x0', 'x1', 'x2', 'x3', 'x4', 'x5'];
      const otherCols = ['y0', 'y1'];
      const name = (id: string) => (id === 's1' ? 'Data' : undefined);
      const lines = (id: string) => (id === 's1' ? {
        idToRowIndex: (rid: string) => { const i = other.indexOf(rid); return i === -1 ? undefined : i; },
        idToColIndex: (cid: string) => { const i = otherCols.indexOf(cid); return i === -1 ? undefined : i; },
        totalRows: other.length, totalCols: otherCols.length,
      } : undefined);
      const onData = (stored: string) => serializeA1(parseInternal(stored), 0, 0, idToRowIndex, idToColIndex, name, lines, 4, 4);
      expect(onData('=SUM({C[y0]S{s1}}:{C[y0]S{s1}})')).toBe('=SUM(Data!A$1:A$6)');
      expect(onData('=SUM({R{x1}C{y0}S{s1}}:{C{y0}S{s1}})')).toBe('=SUM(Data!$A$2:$A$6)');
      expect(onData('=SUM({R{x0}S{s1}}:{R{x0}S{s1}})')).toBe('=SUM(Data!$A$1:$B$1)');
    });
  });
});

// ─── serializeR1C1 ───────────────────────────────────────────────────────────

describe('serializeR1C1', () => {
  const rowIds = ['r0', 'r1', 'r2', 'r3'];
  const colIds = ['c0', 'c1', 'c2', 'c3'];
  const idToRowIndex = (id: string) => { const i = rowIds.indexOf(id); return i === -1 ? undefined : i; };
  const idToColIndex = (id: string) => { const i = colIds.indexOf(id); return i === -1 ? undefined : i; };

  it('serializes absolute ref as R1C1 (1-based)', () => {
    const ast = parseInternal('={R{r0}C{c0}}');
    expect(serializeR1C1(ast, 0, 0, idToRowIndex, idToColIndex)).toBe('=R1C1');
  });

  it('serializes relative ref with zero offset as bare RC', () => {
    const ast = parseInternal('={R[r0]C[c0]}');
    expect(serializeR1C1(ast, 0, 0, idToRowIndex, idToColIndex)).toBe('=RC');
  });

  it('serializes relative ref with offset', () => {
    const ast = parseInternal('={R[r0]C[c0]}');
    // r0 is at index 0, cell is at row 2 → offset = 0 - 2 = -2
    expect(serializeR1C1(ast, 2, 2, idToRowIndex, idToColIndex)).toBe('=R[-2]C[-2]');
  });

  it('serializes mixed ref', () => {
    const ast = parseInternal('={R{r0}C[c1]}');
    expect(serializeR1C1(ast, 0, 0, idToRowIndex, idToColIndex)).toBe('=R1C[1]');
  });

  it('returns #REF! for unknown id', () => {
    const ast = parseInternal('={R{gone}C{c0}}');
    expect(serializeR1C1(ast, 0, 0, idToRowIndex, idToColIndex)).toBe('=#REF!');
  });

  it('serializes expression', () => {
    const ast = parseInternal('={R[r0]C[c0]}+{R{r1}C{c1}}');
    expect(serializeR1C1(ast, 0, 0, idToRowIndex, idToColIndex)).toBe('=RC+R2C2');
  });
});

// ─── Cross-format round-trips ────────────────────────────────────────────────

describe('cross-format round-trips', () => {
  const rowIds = ['r0', 'r1', 'r2', 'r3'];
  const colIds = ['c0', 'c1', 'c2', 'c3'];
  const lookupRow = (idx: number) => rowIds[idx];
  const lookupCol = (idx: number) => colIds[idx];
  const idToRowIndex = (id: string) => { const i = rowIds.indexOf(id); return i === -1 ? undefined : i; };
  const idToColIndex = (id: string) => { const i = colIds.indexOf(id); return i === -1 ? undefined : i; };

  const a1Formulas = ['=A1', '=B3+C4', '=$A$1', '=SUM(A1:D4)', '=$B1+A$2'];

  it.each(a1Formulas)('A1 → canonical → A1: %s at (1,1)', (formula) => {
    const ast = parseFormula(formula, 1, 1, lookupRow, lookupCol);
    const back = serializeA1(ast, 1, 1, idToRowIndex, idToColIndex);
    expect(back).toBe(formula);
  });

  it('R1C1 → canonical → R1C1', () => {
    const ast = parseFormula('=R1C1+R[0]C[1]', 0, 0, lookupRow, lookupCol);
    const back = serializeR1C1(ast, 0, 0, idToRowIndex, idToColIndex);
    expect(back).toBe('=R1C1+RC[1]');
  });
});

// ─── extractCellRefs ─────────────────────────────────────────────────────────

describe('extractCellRefs', () => {
  it('extracts a single cell ref', () => {
    const refs = extractCellRefs(parseInternal('={R[r0]C[c0]}'));
    expect(refs).toHaveLength(1);
    expect(refs[0].type).toBe('cellRef');
  });

  it('extracts a range', () => {
    const refs = extractCellRefs(parseInternal('={R[a]C[b]}:{R[c]C[d]}'));
    expect(refs).toHaveLength(1);
    expect(refs[0].type).toBe('range');
  });

  it('extracts refs from a complex formula', () => {
    const refs = extractCellRefs(parseInternal('=SUM({R[a]C[b]}:{R[c]C[d]})+{R[e]C[f]}'));
    expect(refs).toHaveLength(2);
    expect(refs[0].type).toBe('range');
    expect(refs[1].type).toBe('cellRef');
  });

  it('returns empty for no-ref formulas', () => {
    expect(extractCellRefs(parseInternal('=42+1'))).toHaveLength(0);
    expect(extractCellRefs(parseInternal('="hello"'))).toHaveLength(0);
  });

  it('extracts refs from nested functions', () => {
    const refs = extractCellRefs(parseInternal('=IF({R[a]C[b]}>{R[c]C[d]},{R[e]C[f]},{R[g]C[h]})'));
    expect(refs).toHaveLength(4);
  });
});

// ─── Error handling ──────────────────────────────────────────────────────────

describe('error handling', () => {
  it('throws FormulaParseError for missing leading =', () => {
    expect(() => parseInternal('A1+B2')).toThrow(FormulaParseError);
  });

  it('throws FormulaParseError for empty formula', () => {
    expect(() => parseInternal('=')).toThrow(FormulaParseError);
  });

  it('throws FormulaParseError for unclosed paren', () => {
    expect(() => parseInternal('=(1+2')).toThrow(FormulaParseError);
  });

  it('throws FormulaParseError for mismatched paren', () => {
    expect(() => parseInternal('=1+2)')).toThrow(FormulaParseError);
  });

  it('throws FormulaParseError for missing operand', () => {
    expect(() => parseInternal('=1+')).toThrow(FormulaParseError);
  });

  it('throws FormulaParseError for unterminated string', () => {
    expect(() => parseInternal('="hello')).toThrow(FormulaParseError);
  });

  it('includes offset in parse errors', () => {
    try {
      parseInternal('=1+');
      fail('should throw');
    } catch (e) {
      expect(e).toBeInstanceOf(FormulaParseError);
      expect((e as FormulaParseError).offset).toBeDefined();
    }
  });
});

// ─── Names, array literals and line breaks (LET, LAMBDA) ─────────────────────

describe('names, array literals and line breaks', () => {
  const types = (f: string) => tokenize(f).filter(t => t.type !== 'EOF').map(t => [t.type, t.value]);

  it('tokenizes a bare name, and the same name called', () => {
    expect(types('=col+col(9)')).toEqual([
      ['NAME', 'col'], ['PLUS', '+'], ['FUNCTION_NAME', 'COL'], ['LPAREN', '('], ['NUMBER', '9'], ['RPAREN', ')'],
    ]);
  });

  it.each(['LOG10', 'ATAN2', 'STDEV.S', 'ARRAY_CONSTRAIN'])('takes %s as a function name', (name) => {
    expect(types(`=${name}(5)`)[0]).toEqual(['FUNCTION_NAME', name]);
    expect(serialize(parseInternal(`=${name}(5)`))).toBe(`=${name}(5)`);
  });

  it('skips line breaks', () => {
    expect(types('=1+\n  2+\r\n3').map(t => t[1])).toEqual(['1', '+', '2', '+', '3']);
  });

  it('parses an array literal, by rows', () => {
    const { body } = parseInternal('={"a",1;{R[r]C[c]},-2}');
    expect(body).toMatchObject({
      type: 'array',
      rows: [
        [{ type: 'string', value: 'a' }, { type: 'number', value: 1 }],
        [{ type: 'cellRef' }, { type: 'unary' }],
      ],
    });
    expect(extractCellRefs(parseInternal('={"a",1;{R[r]C[c]},-2}'))).toHaveLength(1);
  });

  it('tells an array that starts with R or C from a stored reference', () => {
    expect(parseInternal('={ROUND(1),2}').body.type).toBe('array');
    expect(parseInternal('={cats}').body.type).toBe('array');
    expect(parseInternal('={{R[r]C[c]},2}').body.type).toBe('array');
    expect(parseInternal('={C{c}}:{C{c}}').body.type).toBe('range');
  });

  it('refuses an array literal left open', () => {
    expect(() => parseInternal('={1,2')).toThrow(FormulaParseError);
    expect(() => parseInternal('={1,2;}')).toThrow(FormulaParseError);
  });

  describe('text is kept as typed', () => {
    it.each([
      '= {R[a]C[b]} +\n  {R[c]C[d]} ',
      '=LET(\n  a, 1,\n  a + 1)',
      '={"x" , 2 ; 3 , 4}',
    ])('serialize keeps the spacing of %j', (f) => {
      expect(serialize(parseInternal(f))).toBe(f);
    });

    it('writes functions and booleans in upper case', () => {
      expect(serialize(parseInternal('=sum(1, true)'))).toBe('=SUM(1, TRUE)');
    });

    it('leaves the case of a call to a name the formula defines', () => {
      const f = '=LET(col, LAMBDA(i, i), col(9))';
      expect(serialize(parseInternal(f))).toBe(f);
    });

    it('gives a range that lost an end as one #REF!', () => {
      expect(serialize(parseInternal('=SUM(#REF!:{R[a]C[b]}, 1)'))).toBe('=SUM(#REF!, 1)');
      expect(serialize(parseInternal('=SUM({R[a]C[b]}:#REF!)'))).toBe('=SUM(#REF!)');
    });
  });

  it('highlights what it can and skips names whole', () => {
    const highlighted = (f: string) => tokenizeA1(f)
      .filter(t => t.type === 'function' || t.type === 'cellRef' || t.type === 'range')
      .map(t => [t.type, f.slice(t.start, t.end)]);
    expect(highlighted('=LET(tax_a1,\n  LOG10(B2), rate2x + tax_a1)')).toEqual([
      ['function', 'LET'], ['function', 'LOG10'], ['cellRef', 'B2'],
    ]);
  });

  it('finds the names a formula uses without defining them', () => {
    const names = (f: string) => unboundNames(parseInternal(f));
    expect(names('=LET(a, 1, b, a, a+b)')).toEqual([]);
    expect(names('=LET(a, b, b, 2, a)')).toEqual(['b']);
    expect(names('=LET(f, LAMBDA(X, x+1), f(2))')).toEqual([]);
    expect(names('=LAMBDA(x, x)+x')).toEqual(['x']);
    expect(names('=Tax_Rate*2')).toEqual(['Tax_Rate']);
  });
});
