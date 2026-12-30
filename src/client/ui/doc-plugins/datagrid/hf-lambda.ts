/**
 * LET, LAMBDA and REDUCE for HyperFormula, which has none of them, and a spill
 * whose size depends on the data.
 *
 * HyperFormula parses a bare name as a named expression and `col(9)` as a call,
 * so the syntax needs nothing. What it lacks is a scope: this module keeps one
 * (`env`) and wraps the interpreter's evaluate method so that a name bound in it
 * wins. That method, `formulaVertex.array.size` and the two memoised helpers are
 * internals; `hf-lambda.test.ts` ("the internals this relies on") says when a
 * new HyperFormula has moved them.
 */
import HyperFormula, {
  FunctionPlugin,
  FunctionArgumentType,
  SimpleRangeValue,
  ArraySize,
  CellError,
  ErrorType,
  type SimpleCellAddress,
} from 'hyperformula';
import { createLogger } from '../../../../shared/logger';

const log = createLogger('hf-lambda');

/* eslint-disable @typescript-eslint/no-explicit-any */
type Value = any;
type Ast = any;
type State = any;

const wrongArity = () => new CellError(ErrorType.NA, 'Wrong number of arguments.');

// ---------------------------------------------------------------------------
// Scope
// ---------------------------------------------------------------------------

/** One bound name. Lookup walks `parent`, so an inner name hides an outer one. */
interface Scope {
  readonly name: string;
  readonly value: Value;
  readonly parent: Scope | null;
}

/**
 * The names in scope at this point of the evaluation, null outside every `LET`
 * and `LAMBDA`. One variable is enough: evaluation is synchronous, and a formula
 * never evaluates another cell's formula from inside its own.
 */
let env: Scope | null = null;

function lookup(name: string): Scope | undefined {
  const wanted = name.toLowerCase();
  for (let scope = env; scope; scope = scope.parent) if (scope.name === wanted) return scope;
  return undefined;
}

/** Evaluate with `scope` in place of `env`, and put `env` back. */
function within<T>(scope: Scope | null, fn: () => T): T {
  const saved = env;
  env = scope;
  try {
    return fn();
  } finally {
    env = saved;
  }
}

/** The name an argument of `LET` or `LAMBDA` declares, or the error it gets. */
function declaredName(ast: Ast): string | CellError {
  if (ast.type === 'NAMED_EXPRESSION') return ast.expressionName.toLowerCase();
  return new CellError(ErrorType.NAME, 'Expected a name here. A name cannot look like a cell (x1).');
}

/**
 * A `LAMBDA` as a value. It is an error so that one that reaches a cell, or a
 * function that knows nothing of lambdas, shows an error and does not crash.
 */
class LambdaValue extends CellError {
  constructor(readonly params: string[], readonly body: Ast, readonly scope: Scope | null) {
    super(ErrorType.VALUE, 'A LAMBDA must be called.');
  }

  /** The interpreter stamps every error with its cell, by copying it into a plain CellError. */
  override attachRootVertex(): CellError {
    return this;
  }
}

function callLambda(interpreter: any, fn: LambdaValue, args: Value[], state: State): Value {
  if (args.length !== fn.params.length) return wrongArity();
  const scope = fn.params.reduce<Scope | null>((parent, name, i) => ({ name, value: args[i], parent }), fn.scope);
  return within(scope, () => interpreter.evaluateAst(fn.body, state));
}

/**
 * A computed array, copied. HyperFormula writes the result of `a + b` into `a`
 * when `a` is a temporary, and a bound value looks like one: without the copy
 * `k = x` in a loop would turn `k` into TRUEs and FALSEs after the first round.
 */
function copied(value: Value): Value {
  return value instanceof SimpleRangeValue && value.isAdHoc()
    ? SimpleRangeValue.onlyValues(value.data.map(row => row.slice()))
    : value;
}

// ---------------------------------------------------------------------------
// Spills sized by the data
//
// HyperFormula asks for the size of a formula's result before it evaluates it,
// and then holds to it: a smaller result is padded, a larger one throws. LET and
// REDUCE cannot know. They answer with the size they came to last time, and when
// that proves wrong the cell is set again once evaluation is over
// (`settleDynamicArrays`), now with the right answer on record.
// ---------------------------------------------------------------------------

interface Size { width: number; height: number }

const sameSize = (a: Size, b: Size) => a.width === b.width && a.height === b.height;

/**
 * The last size of each outermost LET and REDUCE, by cell and formula text (a
 * hash of the syntax tree). Not by the tree itself: setting a cell again parses a
 * new one. It outlives an engine, so a rebuilt workbook starts with the sizes.
 */
const sizes = new Map<string, Size>();
const MAX_SIZES = 5_000;

const astIds = new WeakMap<object, string>();

function astId(ast: Ast): string {
  let id = astIds.get(ast);
  if (id === undefined) {
    const text = JSON.stringify(ast);
    let hash = 0;
    for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0;
    id = `${text.length}.${hash}`;
    astIds.set(ast, id);
  }
  return id;
}

const cellKey = ({ sheet, col, row }: SimpleCellAddress) => `${sheet}:${col}:${row}`;
const callKey = (ast: Ast, state: State) => `${cellKey(state.formulaAddress)}|${astId(ast)}`;

/** What one engine has to do next. Per engine: Monte Carlo builds a second one. */
interface Engine {
  /** Cells whose result did not have the size they were laid out with. */
  readonly resize: Map<string, { address: SimpleCellAddress; want: Size; results: Map<string, Value> }>;
  /** The size each cell was last set again for: one that still does not fit cannot be helped. */
  readonly attempted: Map<string, Size>;
  /** The results of the cell being set again, when nothing it reads can have changed. */
  reuse: { cell: string; results: Map<string, Value> } | null;
}

const engines = new WeakMap<object, Engine>();

/** The outermost LETs and REDUCEs of the formula being evaluated, with their results. */
let formulaResults: Map<string, Value> | null = null;
/** Whether evaluation is inside one of them, whose own size decides. */
let insideDynamic = false;

/** Run the evaluation of a LET or a REDUCE, recording the size it comes to. */
function dynamicArray(engine: Engine, ast: Ast, state: State, compute: () => Value): Value {
  if (insideDynamic || !formulaResults) return compute();
  const key = callKey(ast, state);
  let value = engine.reuse?.cell === cellKey(state.formulaAddress) ? engine.reuse.results.get(key) : undefined;
  if (value === undefined) {
    insideDynamic = true;
    try {
      value = compute();
    } finally {
      insideDynamic = false;
    }
  }
  sizes.delete(key);
  if (value instanceof SimpleRangeValue) {
    if (sizes.size >= MAX_SIZES) sizes.delete(sizes.keys().next().value!);
    sizes.set(key, { width: value.width(), height: value.height() });
  }
  formulaResults.set(key, value);
  return copied(value);
}

/** `value` in the shape of its cell, noting the cell for `settleDynamicArrays` if that is not the shape of `value`. */
function fitToCell(engine: Engine, value: Value, results: Map<string, Value>, state: State): Value {
  const isArray = value instanceof SimpleRangeValue;
  const array = state.formulaVertex.array;
  const laidOut: Size = array ? { width: array.size.width, height: array.size.height } : { width: 1, height: 1 };
  const want: Size = isArray ? { width: value.width(), height: value.height() } : { width: 1, height: 1 };
  const cell = cellKey(state.formulaAddress);
  if (sameSize(want, laidOut)) {
    engine.attempted.delete(cell);
    return value;
  }
  if (results.size > 0) {
    const attempted = engine.attempted.get(cell);
    if (attempted && sameSize(attempted, want)) log.debug('a spill does not fit the size predicted for it', { cell, want, laidOut });
    else engine.resize.set(cell, { address: state.formulaAddress, want, results });
  } else if (!array) {
    return value;
  }
  // A larger result than the cell was laid out for throws out of HyperFormula.
  // Cut it here, at the root, and nowhere deeper: inside `SUM(LET(…))` the size
  // is asked for all the same, and cutting there would change the sum.
  if (!isArray || (want.width <= laidOut.width && want.height <= laidOut.height)) return value;
  return SimpleRangeValue.onlyValues(value.data.slice(0, laidOut.height).map(row => row.slice(0, laidOut.width)));
}

const MAX_ROUNDS = 3;

/**
 * Lay out again the spills whose size changed. Call after every evaluation,
 * before reading results.
 *
 * `blocked` are the cells that showed `#SPILL!` before the change that was just
 * evaluated. HyperFormula leaves them that way when the cell in the way is
 * cleared; set again, they spill.
 */
export function settleDynamicArrays(hf: HyperFormula, blocked: readonly SimpleCellAddress[] = []): void {
  const engine = engines.get((hf as any).dependencyGraph);
  if (!engine) return;
  let extra = blocked.filter(address => (hf.getCellValue(address) as any)?.value === '#SPILL!');
  let round = 0;
  for (; engine.resize.size + extra.length > 0 && round < MAX_ROUNDS; round++) {
    const cells = [...engine.resize.entries()];
    engine.resize.clear();
    // One cell alone reads what it read a moment ago, so its result stands. Of
    // several, one may read the spill of another.
    engine.reuse = cells.length === 1 && extra.length === 0 ? { cell: cells[0][0], results: cells[0][1].results } : null;
    hf.suspendEvaluation();
    try {
      for (const [cell, { address, want }] of cells) {
        engine.attempted.set(cell, want);
        setAgain(hf, address);
      }
      for (const address of extra) setAgain(hf, address);
    } finally {
      hf.resumeEvaluation();
      engine.reuse = null;
    }
    extra = [];
  }
  if (engine.resize.size > 0) {
    log.warn(`${engine.resize.size} spills still change size after ${round} rounds, and are shown cut or padded`);
    engine.resize.clear();
  }
}

function setAgain(hf: HyperFormula, address: SimpleCellAddress): void {
  const formula = hf.getCellFormula(address);
  if (formula) hf.setCellContents(address, formula);
}

// ---------------------------------------------------------------------------
// The interpreter hook
// ---------------------------------------------------------------------------

const MEMO_LIMIT = 50_000;

/** Remember what a pure function of one string answered. */
function memoised<T>(fn: (text: string) => T): (text: string) => T {
  const known = new Map<string, T>();
  return (text) => {
    const found = known.get(text);
    if (found !== undefined || known.has(text)) return found!;
    if (known.size >= MEMO_LIMIT) known.clear();
    const value = fn(text);
    known.set(text, value);
    return value;
  };
}

let formulaEvaluated: (() => void) | null = null;

/** Call `cb` for each formula any engine is about to evaluate, or no longer with null. */
export function onFormulaEvaluated(cb: (() => void) | null): void {
  formulaEvaluated = cb;
}

/** Once per engine, from the plugin's constructor. */
function hookInterpreter(interpreter: any): Engine {
  const existing = engines.get(interpreter.dependencyGraph);
  if (existing) return existing;
  const engine: Engine = { resize: new Map(), attempted: new Map(), reuse: null };
  engines.set(interpreter.dependencyGraph, engine);

  // Every comparison of two strings first tries to read both as dates, and every
  // COUNTIF normalises each cell again: most of the time of a COUNTIF over
  // thousands of names went there.
  const arithmetic = interpreter.arithmeticHelper;
  const dates = arithmetic.dateTimeHelper;
  dates.dateStringToDateNumber = memoised(dates.dateStringToDateNumber.bind(dates));
  arithmetic.normalizeString = memoised(arithmetic.normalizeString.bind(arithmetic));

  // `k = x` inside a REDUCE compares every row with every name. Two texts in
  // plain ASCII, neither a date, are equal when they are in lower case, which is
  // what the collator answers more slowly. Null leaves a text to HyperFormula.
  const plainKey = memoised((text: string) => (
    /^[\x20-\x7e]*$/.test(text) && dates.dateStringToDateNumber(text) === undefined ? text.toLowerCase() : null));
  const equal = arithmetic.eq;
  if (!arithmetic.config.caseSensitive && !arithmetic.config.ignorePunctuation) {
    arithmetic.eq = (left: Value, right: Value): boolean => {
      if (typeof left === 'string' && typeof right === 'string') {
        const a = plainKey(left);
        const b = a === null ? null : plainKey(right);
        if (a !== null && b !== null) return a === b;
      }
      return equal(left, right);
    };
  }

  const evaluate = interpreter.evaluateAstWithoutPostprocessing;
  interpreter.evaluateAstWithoutPostprocessing = function (ast: Ast, state: State): Value {
    if (env) {
      if (ast.type === 'NAMED_EXPRESSION') {
        const bound = lookup(ast.expressionName);
        if (bound) return copied(bound.value);
      } else if (ast.type === 'FUNCTION_CALL') {
        const bound = lookup(ast.procedureName);
        if (bound?.value instanceof LambdaValue) {
          return callLambda(this, bound.value, ast.args.map((arg: Ast) => this.evaluateAst(arg, state)), state);
        }
      }
    }
    // Only the root of a cell's formula is laid out. `formulaVertex` is not set
    // for a formula that is in no cell (`calculateFormula`).
    if (formulaResults || !state.formulaVertex) return evaluate.call(this, ast, state);
    // Named expressions (TRUE and FALSE) are formulas of a sheet -1.
    if (formulaEvaluated && state.formulaAddress.sheet >= 0) formulaEvaluated();
    const results = formulaResults = new Map<string, Value>();
    try {
      return fitToCell(engine, evaluate.call(this, ast, state), results, state);
    } finally {
      formulaResults = null;
      insideDynamic = false;
    }
  };
  return engine;
}

// ---------------------------------------------------------------------------
// LET, LAMBDA, REDUCE
// ---------------------------------------------------------------------------

class LambdaPlugin extends FunctionPlugin {
  // No `parameters`: these evaluate their arguments themselves. `runFunction`
  // would evaluate a name where it is declared, and coerce a lambda.
  static implementedFunctions = {
    'LET': { method: 'let', sizeOfResultArrayMethod: 'dynamicSize' },
    'LAMBDA': { method: 'lambda' },
    'REDUCE': { method: 'reduce', sizeOfResultArrayMethod: 'dynamicSize' },
  } as any;

  private readonly engine: Engine;

  constructor(interpreter: any) {
    super(interpreter);
    this.engine = hookInterpreter(interpreter);
  }

  /** `LET(name, value, …, result)`: each value sees the names before it. */
  let(ast: Ast, state: State): Value {
    const { args } = ast;
    if (args.length < 3 || args.length % 2 === 0) return wrongArity();
    return dynamicArray(this.engine, ast, state, () => within(env, () => {
      for (let i = 0; i < args.length - 1; i += 2) {
        const name = declaredName(args[i]);
        if (name instanceof CellError) return name;
        env = { name, value: this.evaluateAst(args[i + 1], state), parent: env };
      }
      return this.evaluateAst(args[args.length - 1], state);
    }));
  }

  /** `LAMBDA(name, …, body)`: a value that remembers the names in scope here. */
  lambda(ast: Ast): Value {
    if (ast.args.length === 0) return wrongArity();
    const params: string[] = [];
    for (const arg of ast.args.slice(0, -1)) {
      const name = declaredName(arg);
      if (name instanceof CellError) return name;
      params.push(name);
    }
    return new LambdaValue(params, ast.args[ast.args.length - 1], env);
  }

  /** `REDUCE(initial, array, LAMBDA(accumulator, item, …))`, row by row. */
  reduce(ast: Ast, state: State): Value {
    if (ast.args.length !== 3) return wrongArity();
    return dynamicArray(this.engine, ast, state, () => {
      const [initial, items, fn] = ast.args.map((arg: Ast) => this.evaluateAst(arg, state));
      if (!(fn instanceof LambdaValue)) {
        return fn instanceof CellError ? fn : new CellError(ErrorType.VALUE, 'REDUCE needs a LAMBDA as its last argument.');
      }
      if (items instanceof CellError) return items;
      let accumulator = initial;
      for (const row of items instanceof SimpleRangeValue ? items.data : [[items]]) {
        for (const item of row) accumulator = callLambda(this.interpreter, fn, [accumulator, item], state);
      }
      return accumulator;
    });
  }

  dynamicSize(ast: Ast, state: State): ArraySize {
    const size = sizes.get(callKey(ast, state));
    return size ? new ArraySize(size.width, size.height) : ArraySize.scalar();
  }
}

// ---------------------------------------------------------------------------
// CHOOSECOLS, CHOOSEROWS
// ---------------------------------------------------------------------------

class ChoosePlugin extends FunctionPlugin {
  static implementedFunctions = {
    'CHOOSECOLS': {
      method: 'choosecols',
      parameters: [{ argumentType: FunctionArgumentType.RANGE }, { argumentType: FunctionArgumentType.ANY }],
      repeatLastArgs: 1,
      sizeOfResultArrayMethod: 'choosecolsSize',
      enableArrayArithmeticForArguments: true,
    },
    'CHOOSEROWS': {
      method: 'chooserows',
      parameters: [{ argumentType: FunctionArgumentType.RANGE }, { argumentType: FunctionArgumentType.ANY }],
      repeatLastArgs: 1,
      sizeOfResultArrayMethod: 'chooserowsSize',
      enableArrayArithmeticForArguments: true,
    },
  };

  choosecols(ast: Ast, state: State): Value {
    return this.runFunction(ast.args, state, this.metadata('CHOOSECOLS'), (range: SimpleRangeValue, ...chosen: Value[]) => {
      const at = positions(chosen, range.width());
      return at instanceof CellError ? at : SimpleRangeValue.onlyValues(range.data.map(row => at.map(i => row[i])));
    });
  }

  chooserows(ast: Ast, state: State): Value {
    return this.runFunction(ast.args, state, this.metadata('CHOOSEROWS'), (range: SimpleRangeValue, ...chosen: Value[]) => {
      const at = positions(chosen, range.height());
      return at instanceof CellError ? at : SimpleRangeValue.onlyValues(at.map(i => range.data[i].slice()));
    });
  }

  choosecolsSize(ast: Ast, state: State): ArraySize {
    if (ast.args.length < 2) return ArraySize.error();
    return new ArraySize(this.chosenCount(ast, state), this.arraySizeForAst(ast.args[0], state).height);
  }

  chooserowsSize(ast: Ast, state: State): ArraySize {
    if (ast.args.length < 2) return ArraySize.error();
    return new ArraySize(this.arraySizeForAst(ast.args[0], state).width, this.chosenCount(ast, state));
  }

  private chosenCount(ast: Ast, state: State): number {
    return ast.args.slice(1).reduce((sum: number, arg: Ast) => {
      const size = this.arraySizeForAst(arg, state);
      return sum + size.width * size.height;
    }, 0);
  }
}

/** 0-based positions from 1-based ones, `-1` being the last. Each argument is a number or an array of them. */
function positions(chosen: Value[], count: number): number[] | CellError {
  const at: number[] = [];
  for (const value of chosen.flatMap(arg => (arg instanceof SimpleRangeValue ? arg.data.flat() : [arg]))) {
    if (value instanceof CellError) return value;
    const n = Math.trunc(Number(rawValue(value)));
    // Not `n < 1`: NaN must fail too.
    if (!(Math.abs(n) >= 1 && Math.abs(n) <= count)) return new CellError(ErrorType.VALUE, `There is no column or row ${String(rawValue(value))} here.`);
    at.push(n > 0 ? n - 1 : count + n);
  }
  return at;
}

/** A number that HyperFormula carries with a format (a date, a percentage, a price) as a plain number. */
export function rawValue(value: Value): Value {
  return value !== null && typeof value === 'object' && 'val' in value ? value.val : value;
}

// ---------------------------------------------------------------------------
// REGEXMATCH, REGEXEXTRACT, REGEXREPLACE
// ---------------------------------------------------------------------------

const TEXT = { argumentType: FunctionArgumentType.STRING };

class RegexPlugin extends FunctionPlugin {
  static implementedFunctions = {
    'REGEXMATCH': { method: 'regexmatch', parameters: [TEXT, TEXT] },
    'REGEXEXTRACT': { method: 'regexextract', parameters: [TEXT, TEXT] },
    'REGEXREPLACE': { method: 'regexreplace', parameters: [TEXT, TEXT, TEXT] },
  };

  regexmatch(ast: Ast, state: State): Value {
    return this.runFunction(ast.args, state, this.metadata('REGEXMATCH'), (subject: string, pattern: string) => {
      const regex = compiled(pattern);
      return regex instanceof CellError ? regex : subject.search(regex) !== -1;
    });
  }

  /** The first group, or the whole match of a pattern with no group. Sheets returns several groups as columns; this does not. */
  regexextract(ast: Ast, state: State): Value {
    return this.runFunction(ast.args, state, this.metadata('REGEXEXTRACT'), (subject: string, pattern: string) => {
      const regex = compiled(pattern);
      if (regex instanceof CellError) return regex;
      regex.lastIndex = 0;
      const match = regex.exec(subject);
      if (!match) return new CellError(ErrorType.NA, 'The text does not match the pattern.');
      return match.length > 1 ? match[1] ?? '' : match[0];
    });
  }

  regexreplace(ast: Ast, state: State): Value {
    return this.runFunction(ast.args, state, this.metadata('REGEXREPLACE'), (subject: string, pattern: string, replacement: string) => {
      const regex = compiled(pattern);
      return regex instanceof CellError ? regex : subject.replace(regex, javaScriptReplacement(replacement));
    });
  }
}

const patterns = new Map<string, RegExp | CellError>();

/** The pattern as a global RegExp. Sheets' RE2 takes flags at the front, `(?i)`; JavaScript takes them apart. */
function compiled(pattern: string): RegExp | CellError {
  let regex = patterns.get(pattern);
  if (regex === undefined) {
    const [front, flags = ''] = /^\(\?([ims]+)\)/.exec(pattern) ?? [''];
    const source = pattern.slice(front.length);
    try {
      regex = new RegExp(source, `g${flags}`);
    } catch {
      regex = new CellError(ErrorType.VALUE, `"${pattern}" is not a valid pattern.`);
    }
    if (patterns.size >= 500) patterns.clear();
    patterns.set(pattern, regex);
  }
  return regex;
}

/**
 * `$1` is a group in both. In Sheets `$0` is the whole match and a backslash
 * takes the next character as it is (`\$`); JavaScript has forms Sheets lacks
 * (`$&`), whose `$` is doubled.
 */
function javaScriptReplacement(replacement: string): string {
  return replacement.replace(/\\(.)|\$0|\$(?!\d)/gs, (match, escaped?: string) => {
    if (match === '$0') return '$&';
    return escaped === undefined || escaped === '$' ? '$$' : escaped;
  });
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export function registerLambdaFunctions(): void {
  for (const plugin of [LambdaPlugin, ChoosePlugin, RegexPlugin]) {
    const names = Object.keys(plugin.implementedFunctions);
    HyperFormula.registerFunctionPlugin(plugin as any, { enGB: Object.fromEntries(names.map(name => [name, name])) });
  }
}
