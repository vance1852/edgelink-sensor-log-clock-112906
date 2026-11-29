// Exact rational linear programming. The analysis needs to know whether an
// ordering holds for *every* feasible clock assignment, not merely whether two
// marginal windows overlap. A small exact two-phase simplex answers that
// without floating-point risk (a "proof" must never come from rounding).

import { gcd } from './interval.mjs';

export class Frac {
  constructor(n, d = 1n) {
    if (typeof n !== 'bigint') n = BigInt(n);
    if (typeof d !== 'bigint') d = BigInt(d);
    if (d === 0n) throw new Error('分母为零');
    if (d < 0n) { n = -n; d = -d; }
    const g = gcd(n, d) || 1n;
    this.n = n / g;
    this.d = d / g;
  }

  static fromPair(pair) {
    return new Frac(pair[0], pair[1]);
  }

  add(o) { return new Frac(this.n * o.d + o.n * this.d, this.d * o.d); }
  sub(o) { return new Frac(this.n * o.d - o.n * this.d, this.d * o.d); }
  mul(o) { return new Frac(this.n * o.n, this.d * o.d); }
  div(o) {
    if (o.n === 0n) throw new Error('分母为零');
    return new Frac(this.n * o.d, this.d * o.n);
  }
  neg() { return new Frac(-this.n, this.d); }
  cmp(o) {
    const l = this.n * o.d;
    const r = o.n * this.d;
    return l < r ? -1 : l > r ? 1 : 0;
  }
  eq(o) { return this.cmp(o) === 0; }
  lt(o) { return this.cmp(o) < 0; }
  lte(o) { return this.cmp(o) <= 0; }
  gt(o) { return this.cmp(o) > 0; }
  gte(o) { return this.cmp(o) >= 0; }
  isZero() { return this.n === 0n; }
  isNeg() { return this.n < 0n; }
  isPos() { return this.n > 0n; }
  toPair() { return [this.n, this.d]; }
  toString() { return this.d === 1n ? `${this.n}` : `${this.n}/${this.d}`; }
}

export const F0 = new Frac(0n);
export const F1 = new Frac(1n);

export function frac(value) {
  if (value instanceof Frac) return value;
  if (Array.isArray(value)) return Frac.fromPair(value);
  if (typeof value === 'number' && Number.isInteger(value)) return new Frac(BigInt(value));
  throw new Error('无法转为精确有理数：' + String(value));
}

function negateAll(list) {
  return list.map(frac).map(value => value.neg());
}

/**
 * maximize c·x subject to A·x <= b and x >= 0.
 *
 * Two-phase simplex with Bland's rule. Bland's rule (smallest-index entering
 * variable, smallest-index leaving variable among ratio ties) guarantees
 * termination; with exact rationals there is no epsilon to hide cycling.
 *
 * Returns { status: 'optimal', value, x } | { status: 'infeasible' } |
 *         { status: 'unbounded' }.
 */
export function maximize(A, b, c) {
  const m = b.length;
  const n = c.length;
  const A_ = A.map(row => row.map(frac));
  const b_ = b.map(frac);
  const c_ = c.map(frac);

  const D = Array.from({ length: m + 2 }, () => Array.from({ length: n + 2 }, () => F0));
  const B = Array.from({ length: m }, (_, i) => n + i);
  const N = Array.from({ length: n + 1 }, (_, j) => j);
  N[n] = -1;

  for (let i = 0; i < m; i++) {
    for (let j = 0; j < n; j++) D[i][j] = A_[i][j];
    D[i][n] = new Frac(-1n);
    D[i][n + 1] = b_[i];
  }
  for (let j = 0; j < n; j++) D[m][j] = c_[j].neg();
  D[m + 1][n] = F1;

  const pivot = (r, s) => {
    const inv = F1.div(D[r][s]);
    for (let i = 0; i < m + 2; i++) {
      if (i === r) continue;
      for (let j = 0; j < n + 2; j++) {
        if (j === s) continue;
        D[i][j] = D[i][j].sub(D[r][j].mul(D[i][s]).mul(inv));
      }
    }
    for (let j = 0; j < n + 2; j++) if (j !== s) D[r][j] = D[r][j].mul(inv);
    for (let i = 0; i < m + 2; i++) if (i !== r) D[i][s] = D[i][s].mul(inv).neg();
    D[r][s] = inv;
    [B[r], N[s]] = [N[s], B[r]];
  };

  const simplex = phase => {
    const x = phase === 1 ? m + 1 : m;
    for (;;) {
      // Bland: smallest variable label with negative reduced cost enters.
      let s = -1;
      for (let j = 0; j <= n; j++) {
        if (phase === 2 && N[j] === -1) continue;
        if (!D[x][j].isNeg()) continue;
        if (s === -1 || N[j] < N[s]) s = j;
      }
      if (s === -1) return true;

      // Bland: minimum ratio; ties broken by smallest basic variable label.
      let r = -1;
      for (let i = 0; i < m; i++) {
        if (!D[i][s].isPos()) continue;
        if (r === -1) { r = i; continue; }
        const lhs = D[i][n + 1].div(D[i][s]);
        const rhs = D[r][n + 1].div(D[r][s]);
        const d = lhs.cmp(rhs);
        if (d < 0 || (d === 0 && B[i] < B[r])) r = i;
      }
      if (r === -1) return false;
      pivot(r, s);
    }
  };

  if (m > 0) {
    let r = 0;
    for (let i = 1; i < m; i++) if (D[i][n + 1].lt(D[r][n + 1])) r = i;
    if (D[r][n + 1].isNeg()) {
      pivot(r, n);
      if (!simplex(1)) return { status: 'infeasible' };
      if (!D[m + 1][n + 1].isZero()) return { status: 'infeasible' };

      // Drive a remaining artificial basic variable out of the basis.
      const art = B.indexOf(-1);
      if (art !== -1) {
        let s = -1;
        for (let j = 0; j <= n; j++) {
          if (N[j] === -1 || D[art][j].isZero()) continue;
          if (s === -1 || N[j] < N[s]) s = j;
        }
        if (s !== -1) pivot(art, s);
      }
    }
  }

  if (!simplex(2)) return { status: 'unbounded' };
  const x = Array.from({ length: n }, () => F0);
  for (let i = 0; i < m; i++) if (B[i] < n) x[B[i]] = D[i][n + 1];
  return { status: 'optimal', value: D[m][n + 1], x };
}

/**
 * Solve with bounded variables in [lo, hi]:
 *   variables: [{ lo: Frac, hi: Frac }]
 *   rows:      [{ expr, sense: '<=' | '>=' | '=', rhs }]
 *   objective: Expression (constant + terms)
 *
 * Variables are shifted to zero and scaled to [0,1], then `maximize` is used.
 * Because the box is finite the problem is never unbounded, but a contradictory
 * variable bound still surfaces as infeasible.
 *
 * Expression = { constant: Frac, terms: Map<index, Frac> }.
 */
export function solveBounded(variables, rows, objective) {
  const active = [];
  for (const [index, variable] of variables.entries()) {
    const lo = frac(variable.lo);
    const hi = frac(variable.hi);
    if (hi.lt(lo)) return { status: 'infeasible' };
    active.push({
      index,
      lo,
      width: hi.sub(lo),
      fixed: hi.eq(lo),
      column: -1,
    });
  }
  let next = 0;
  for (const entry of active) {
    if (!entry.fixed) entry.column = next++;
  }
  const width = next;

  const expand = expression => {
    let constant = frac(expression.constant ?? 0);
    const coeffs = Array.from({ length: width }, () => F0);
    for (const [index, coefficient] of expression.terms) {
      const entry = active[index];
      if (!entry) throw new Error('表达式引用了未知变量 ' + index);
      const value = frac(coefficient);
      constant = constant.add(value.mul(entry.lo));
      if (!entry.fixed) coeffs[entry.column] = coeffs[entry.column].add(value.mul(entry.width));
    }
    return { constant, coeffs };
  };

  const A = [];
  const b = [];
  const addRow = (coeffs, rhs) => {
    if (coeffs.every(coefficient => coefficient.isZero())) {
      if (rhs.isNeg()) return false;
      return true;
    }
    A.push(coeffs);
    b.push(rhs);
    return true;
  };

  // y_j <= 1 for each non-fixed variable.
  for (let j = 0; j < width; j++) {
    const coeffs = Array.from({ length: width }, () => F0);
    coeffs[j] = F1;
    addRow(coeffs, F1);
  }

  for (const row of rows) {
    const { constant, coeffs } = expand(row.expr);
    const rhs = frac(row.rhs).sub(constant);
    let ok;
    if (row.sense === '<=') {
      ok = addRow(coeffs, rhs);
    } else if (row.sense === '>=') {
      ok = addRow(negateAll(coeffs), rhs.neg());
    } else if (row.sense === '=') {
      ok = addRow(coeffs, rhs) && addRow(negateAll(coeffs), rhs.neg());
    } else {
      throw new Error('未知约束方向 ' + row.sense);
    }
    if (!ok) return { status: 'infeasible' };
  }

  const objectiveExpanded = expand(objective);
  const result = maximize(A, b, objectiveExpanded.coeffs);
  if (result.status !== 'optimal') return result;

  const assignments = active.map(entry => {
    if (entry.fixed) return entry.lo;
    return entry.lo.add(result.x[entry.column].mul(entry.width));
  });
  return {
    status: 'optimal',
    value: objectiveExpanded.constant.add(result.value),
    assignments,
  };
}

export function expr(constant = F0, terms = new Map()) {
  return { constant: frac(constant), terms: new Map(terms) };
}

export function term(index, coefficient = F1) {
  return { constant: F0, terms: new Map([[index, frac(coefficient)]]) };
}

export function addExpr(a, b, factor = F1) {
  const scale = frac(factor);
  const terms = new Map(a.terms);
  for (const [index, coefficient] of b.terms) {
    terms.set(index, (terms.get(index) ?? F0).add(scale.mul(coefficient)));
  }
  return { constant: a.constant.add(scale.mul(b.constant)), terms };
}

export function scaleExpr(a, factor) {
  const scale = frac(factor);
  const terms = new Map();
  for (const [index, coefficient] of a.terms) terms.set(index, coefficient.mul(scale));
  return { constant: a.constant.mul(scale), terms };
}
