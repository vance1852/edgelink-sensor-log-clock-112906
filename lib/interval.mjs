// Exact closed intervals over rational endpoints. Using BigInt rationals keeps
// drift arithmetic (1/1.02 etc.) from turning into floating-point noise, so a
// "provable" ordering can never come from a rounding accident.

export function gcd(a, b) {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b) [a, b] = [b, a % b];
  return a;
}

function rat(n, d) {
  if (!Number.isInteger(n) || !Number.isInteger(d) || d === 0) {
    throw new Error(`不是可表示的整数比 ${n}/${d}`);
  }
  let nn = BigInt(n);
  let dd = BigInt(d);
  if (dd < 0n) { nn = -nn; dd = -dd; }
  const g = gcd(nn, dd) || 1n;
  return [nn / g, dd / g];
}

// Public constructor: R(decimal) for a decimal value, R(n, d) for an exact
// integer ratio.
export const R = (n, d) => (d === undefined ? parseRational(n) : rat(n, d));

export function add(a, b) { return [a[0] * b[1] + b[0] * a[1], a[1] * b[1]]; }
export function sub(a, b) { return [a[0] * b[1] - b[0] * a[1], a[1] * b[1]]; }
export function mul(a, b) { return [a[0] * b[0], a[1] * b[1]]; }

export function div(a, b) {
  if (b[0] === 0n) throw new Error('除数为零');
  let n = a[0] * b[1];
  let d = a[1] * b[0];
  if (d < 0n) { n = -n; d = -d; }
  return [n, d];
}

export function cmp(a, b) {
  const l = a[0] * b[1];
  const r = b[0] * a[1];
  return l < r ? -1 : l > r ? 1 : 0;
}

export const eq = (a, b) => cmp(a, b) === 0;
export const lt = (a, b) => cmp(a, b) < 0;
export const lte = (a, b) => cmp(a, b) <= 0;
export const gt = (a, b) => cmp(a, b) > 0;
export const gte = (a, b) => cmp(a, b) >= 0;
export const max = (a, b) => (gte(a, b) ? a : b);
export const min = (a, b) => (lte(a, b) ? a : b);
export const neg = a => [-a[0], a[1]];
export const abs = a => (a[0] < 0n ? neg(a) : a);

/** Parse a decimal or "n/d" string (or safe integer) into a rational. */
export function parseRational(value) {
  if (typeof value === 'bigint') return [value, 1n];
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('不是有限数值 ' + value);
    // Number#toString is the shortest round-tripping decimal in JS.
    return parseRational(String(value));
  }
  if (typeof value !== 'string') throw new Error('不是可解析的数值 ' + value);
  const trimmed = value.trim();
  const ratio = /^([+-]?\d+)\/(\d+)$/.exec(trimmed);
  if (ratio) {
    const n = BigInt(ratio[1]);
    const d = BigInt(ratio[2]);
    if (d === 0n) throw new Error('分母为零 ' + value);
    const g = gcd(n, d) || 1n;
    return [n / g, d / g];
  }
  const m = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!m) throw new Error('不是十进制数 ' + value);
  const sign = m[1] === '-' ? -1n : 1n;
  const frac = m[3] ?? '';
  const n = BigInt(m[2] + frac) * sign;
  return [n, 10n ** BigInt(frac.length)];
}

export function toNumber(r) {
  // Division of BigInts truncates; do it in Number space with a safe ratio.
  return Number(r[0]) / Number(r[1]);
}

export function format(r) {
  return `${r[0]}/${r[1]}`;
}

/** Closed interval [lo, hi] as a pair of rationals. */
export function interval(lo, hi) {
  if (gt(lo, hi)) throw new Error(`区间下界 ${format(lo)} 大于上界 ${format(hi)}`);
  return { lo, hi };
}

export const EMPTY = null;

export function intersect(a, b) {
  if (!a || !b) return EMPTY;
  const lo = max(a.lo, b.lo);
  const hi = min(a.hi, b.hi);
  return lte(lo, hi) ? { lo, hi } : EMPTY;
}

export function hull(a, b) {
  if (!a) return b;
  if (!b) return a;
  return { lo: min(a.lo, b.lo), hi: max(a.hi, b.hi) };
}

/** A closed interval is degenerate when both bounds are equal. */
export const isPoint = a => !!a && eq(a.lo, a.hi);

export function contains(a, r) {
  return !!a && lte(a.lo, r) && lte(r, a.hi);
}

/**
 * Decisions between two intervals in a common frame.
 * 'before' / 'after' when strictly separated; 'coincident' when both are
 * points at the same value (only ever used for the same event); otherwise
 * 'unordered'.
 */
export function relate(a, b) {
  if (!a || !b) return 'unknown';
  if (lt(a.hi, b.lo)) return 'before';
  if (lt(b.hi, a.lo)) return 'after';
  if (isPoint(a) && isPoint(b) && eq(a.lo, b.lo)) return 'coincident';
  return 'unordered';
}

export function diameter(a) {
  return a ? sub(a.hi, a.lo) : null;
}

/** [v - d, v + d] */
export function around(v, d) {
  return interval(sub(v, d), add(v, d));
}
