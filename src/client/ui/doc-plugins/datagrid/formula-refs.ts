import type { CellRef, FormulaAST, FormulaNode, RangeRef } from './formula-ast';

// ─── Utilities ───────────────────────────────────────────────────────────────

/** Single home for the AST walk: `visit` recurses via the `map` it's given. */
export function mapFormulaNodes<T>(
  node: FormulaNode,
  visit: (node: FormulaNode, map: (n: FormulaNode) => T) => T,
): T {
  const map = (n: FormulaNode): T => mapFormulaNodes(n, visit);
  return visit(node, map);
}

/** The parts of a node, in source order. A range is one reference: its ends are not parts. */
export function childNodes(node: FormulaNode): readonly FormulaNode[] {
  switch (node.type) {
    case 'binary': return [node.left, node.right];
    case 'unary': return [node.operand];
    case 'function': return node.args;
    case 'paren': return [node.expr];
    case 'array': return node.rows.flat();
    default: return [];
  }
}

/** Extract all cell references and range references from an AST. */
export function extractCellRefs(ast: FormulaAST): (CellRef | RangeRef)[] {
  const refs: (CellRef | RangeRef)[] = [];
  mapFormulaNodes(ast.body, (node, map) => {
    if (node.type === 'cellRef' || node.type === 'range') refs.push(node);
    childNodes(node).forEach(map);
    return 0;
  });
  return refs;
}

/**
 * The names a formula uses that no `LET` or `LAMBDA` around them defines, each
 * once. Such a formula shows `#NAME?`.
 */
export function unboundNames(ast: FormulaAST): string[] {
  const found = new Set<string>();
  const visit = (node: FormulaNode, bound: ReadonlySet<string>): void => {
    if (node.type === 'name' && !bound.has(node.name.toLowerCase())) found.add(node.name);
    // LET(name, value, …, body) and LAMBDA(name, …, body): a name is in scope for
    // what comes after it, and after its value in LET.
    const step = node.type !== 'function' ? 0 : node.name === 'LET' ? 2 : node.name === 'LAMBDA' ? 1 : 0;
    const parts = childNodes(node);
    const scope = step > 0 ? new Set(bound) : bound as Set<string>;
    let pending: string | undefined;
    parts.forEach((part, i) => {
      const defines = step > 0 && i < parts.length - 1 && i % step === 0 && part.type === 'name';
      if (defines) pending = part.name.toLowerCase();
      else visit(part, scope);
      if (pending !== undefined && (step === 1 || !defines)) {
        scope.add(pending);
        pending = undefined;
      }
    });
  };
  visit(ast.body, new Set());
  return [...found];
}
