// Safe arithmetic expression evaluator used by the independent audit.
// Supports numbers, identifiers (fact / calculation ids), + - * / ^ %, parentheses,
// comparison operators (for constraints) and a small set of functions.
// No eval(), no property access, no arbitrary code.

const FUNCS = {
  abs: (a) => Math.abs(a),
  sqrt: (a) => Math.sqrt(a),
  ln: (a) => Math.log(a),
  log10: (a) => Math.log10(a),
  exp: (a) => Math.exp(a),
  pow: (a, b) => Math.pow(a, b),
  min: (...a) => Math.min(...a),
  max: (...a) => Math.max(...a),
  sum: (...a) => a.reduce((s, x) => s + x, 0),
  avg: (...a) => a.reduce((s, x) => s + x, 0) / a.length,
  round: (a, d = 0) => Math.round(a * 10 ** d) / 10 ** d,
};

function tokenize(src) {
  const toks = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (/[0-9.]/.test(c)) {
      let j = i;
      while (j < src.length && /[0-9._eE]/.test(src[j])) {
        if ((src[j] === 'e' || src[j] === 'E') && /[+-]/.test(src[j + 1])) j++;
        j++;
      }
      const raw = src.slice(i, j).replace(/_/g, '');
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new Error(`Invalid number "${raw}"`);
      toks.push({ t: 'num', v: n });
      i = j; continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j])) j++;
      toks.push({ t: 'id', v: src.slice(i, j) });
      i = j; continue;
    }
    const two = src.slice(i, i + 2);
    if (['<=', '>=', '==', '!=', '&&', '||'].includes(two)) { toks.push({ t: 'op', v: two }); i += 2; continue; }
    if ('+-*/^(),<>%'.includes(c)) { toks.push({ t: 'op', v: c }); i++; continue; }
    throw new Error(`Unexpected character "${c}"`);
  }
  return toks;
}

function parse(src) {
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p];
  const eat = (v) => {
    const t = toks[p];
    if (!t || t.v !== v) throw new Error(`Expected "${v}"`);
    p++;
  };
  function orExpr() {
    let l = andExpr();
    while (peek() && peek().v === '||') { p++; l = { k: 'bin', op: '||', l, r: andExpr() }; }
    return l;
  }
  function andExpr() {
    let l = cmp();
    while (peek() && peek().v === '&&') { p++; l = { k: 'bin', op: '&&', l, r: cmp() }; }
    return l;
  }
  function cmp() {
    let l = add();
    while (peek() && ['<', '>', '<=', '>=', '==', '!='].includes(peek().v)) {
      const op = toks[p++].v; l = { k: 'bin', op, l, r: add() };
    }
    return l;
  }
  function add() {
    let l = mul();
    while (peek() && (peek().v === '+' || peek().v === '-')) { const op = toks[p++].v; l = { k: 'bin', op, l, r: mul() }; }
    return l;
  }
  function mul() {
    let l = unary();
    while (peek() && (peek().v === '*' || peek().v === '/' || peek().v === '%')) { const op = toks[p++].v; l = { k: 'bin', op, l, r: unary() }; }
    return l;
  }
  function unary() {
    if (peek() && peek().v === '-') { p++; return { k: 'neg', a: unary() }; }
    if (peek() && peek().v === '+') { p++; return unary(); }
    return power();
  }
  function power() {
    const b = atom();
    if (peek() && peek().v === '^') { p++; return { k: 'bin', op: '^', l: b, r: unary() }; }
    return b;
  }
  function atom() {
    const t = toks[p++];
    if (!t) throw new Error('Unexpected end of expression');
    if (t.t === 'num') return { k: 'num', v: t.v };
    if (t.t === 'id') {
      if (peek() && peek().v === '(') {
        const fn = t.v.toLowerCase();
        if (!FUNCS[fn]) throw new Error(`Unknown function "${t.v}"`);
        p++;
        const args = [];
        if (peek() && peek().v !== ')') {
          args.push(orExpr());
          while (peek() && peek().v === ',') { p++; args.push(orExpr()); }
        }
        eat(')');
        return { k: 'call', fn, args };
      }
      return { k: 'id', v: t.v };
    }
    if (t.v === '(') { const e = orExpr(); eat(')'); return e; }
    throw new Error(`Unexpected "${t.v}"`);
  }
  const ast = orExpr();
  if (p !== toks.length) throw new Error(`Unexpected "${toks[p].v}"`);
  return ast;
}

function identifiers(ast, out = new Set()) {
  if (!ast) return out;
  if (ast.k === 'id') out.add(ast.v);
  if (ast.k === 'bin') { identifiers(ast.l, out); identifiers(ast.r, out); }
  if (ast.k === 'neg') identifiers(ast.a, out);
  if (ast.k === 'call') ast.args.forEach((a) => identifiers(a, out));
  return out;
}

function evaluate(ast, scope) {
  switch (ast.k) {
    case 'num': return ast.v;
    case 'id': {
      if (!(ast.v in scope)) throw new Error(`Unknown reference "${ast.v}"`);
      const v = scope[ast.v];
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`Reference "${ast.v}" has no numeric value`);
      return v;
    }
    case 'neg': return -evaluate(ast.a, scope);
    case 'call': return FUNCS[ast.fn](...ast.args.map((a) => evaluate(a, scope)));
    case 'bin': {
      const l = evaluate(ast.l, scope), r = evaluate(ast.r, scope);
      switch (ast.op) {
        case '+': return l + r;
        case '-': return l - r;
        case '*': return l * r;
        case '/': if (r === 0) throw new Error('Division by zero'); return l / r;
        case '%': return l % r;
        case '^': return Math.pow(l, r);
        case '<': return l < r ? 1 : 0;
        case '>': return l > r ? 1 : 0;
        case '<=': return l <= r ? 1 : 0;
        case '>=': return l >= r ? 1 : 0;
        case '==': return Math.abs(l - r) <= 1e-9 * Math.max(1, Math.abs(l), Math.abs(r)) ? 1 : 0;
        case '!=': return Math.abs(l - r) > 1e-9 * Math.max(1, Math.abs(l), Math.abs(r)) ? 1 : 0;
        case '&&': return l && r ? 1 : 0;
        case '||': return l || r ? 1 : 0;
      }
    }
  }
  throw new Error('Invalid expression');
}

function safeEval(src, scope) {
  try {
    const ast = parse(String(src));
    const v = evaluate(ast, scope);
    if (!Number.isFinite(v)) return { ok: false, error: 'Result is not a finite number' };
    return { ok: true, value: v, refs: [...identifiers(ast)] };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function refsOf(src) {
  try { return [...identifiers(parse(String(src)))]; } catch { return []; }
}

module.exports = { safeEval, refsOf };
