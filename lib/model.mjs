// Feasibility model for one clock hypothesis.
//
// A hypothesis fixes, for every labelled `seen` record it covers, which source
// pulse that mark belongs to. Under a hypothesis the unknowns are
//
//   rho[p]          shared global time of source pulse p        (p.ref hull)
//   offset[r]       clock offset of run r = node + boot           (derived box)
//   rate[r]         clock rate of run r                        (drift box)
//   delay[e→p]      observation delay of that mark               (lag box)
//
// and each anchor contributes the equality
//
//   offset[r] + rate[r]*ticks  ==  rho[p] + delay[e→p].
//
// Because a pulse is one variable, two runs that observed the same pulse are
// coupled: their offsets can only slide together. This is exactly the joint
// constraint that intersecting two per-event windows throws away.
//
// A run is `anchored` when the hypothesis covers at least one of its marks.
// A run with no anchor has a free offset; its events have no global position,
// so comparisons against another run are unknown rather than wide-but-finite.

import { R } from './interval.mjs';
import { Frac, F0, F1, expr, term, addExpr, scaleExpr, solveBounded } from './lp.mjs';

const pairFrac = pair => Frac.fromPair(pair);

function maxFrac(a, b) {
  return a.gt(b) ? a : b;
}

function minFrac(a, b) {
  return a.lt(b) ? a : b;
}

/** Necessary box for a run offset implied by one anchor link. */
function offsetBox(link, run) {
  const ticks = pairFrac(R(link.event.ticks));
  const ref = link.pulse.ref;
  const lag = link.event.lag;
  const drift = run.drift;
  return {
    lo: pairFrac(ref.lo).add(pairFrac(lag.lo)).sub(pairFrac(drift.hi).mul(ticks)),
    hi: pairFrac(ref.hi).add(pairFrac(lag.hi)).sub(pairFrac(drift.lo).mul(ticks)),
  };
}

/**
 * Build the bounded LP for a set of anchor links.
 * Returns { status: 'no-anchors' } | { status: 'infeasible', links } |
 *         { status: 'ok', variables, rows, index, usedRuns, usedPulses, links }.
 */
export function buildModel(normalized, links) {
  const { runs } = normalized;
  if (links.length === 0) return { status: 'no-anchors' };

  const usedPulses = new Map();
  const usedRuns = new Map();
  for (const link of links) {
    const run = runs.get(link.event.runKey);
    if (!run) {
      throw new Error(
        `同步锚引用了没有本地记录的 run ${link.event.runKey}，无法确定其时钟漂移`,
      );
    }
    usedPulses.set(link.pulse.id, link.pulse);
    usedRuns.set(link.event.runKey, run);
  }

  // Intersect every anchor's necessary offset box per run. The box is a
  // relaxation of the true projection, so using it as a variable bound never
  // removes a feasible solution; an empty box is a genuine contradiction.
  const boxes = new Map();
  const boxesByRun = new Map();
  for (const link of links) {
    const run = runs.get(link.event.runKey);
    if (!run) throw new Error('未知 run ' + link.event.runKey);
    const box = offsetBox(link, run);
    if (box.lo.gt(box.hi)) {
      return { status: 'infeasible', links: [link] };
    }
    const current = boxes.get(link.event.runKey);
    const next = current
      ? { lo: maxFrac(current.lo, box.lo), hi: minFrac(current.hi, box.hi) }
      : box;
    if (next.lo.gt(next.hi)) {
      const linksOfRun = links.filter(other => other.event.runKey === link.event.runKey);
      return { status: 'infeasible', links: linksOfRun };
    }
    boxes.set(link.event.runKey, next);
    if (!boxesByRun.has(link.event.runKey)) boxesByRun.set(link.event.runKey, []);
    boxesByRun.get(link.event.runKey).push(link);
  }

  const variables = [];
  const index = {
    pulse: new Map(),
    offset: new Map(),
    rate: new Map(),
    delay: new Map(),
  };

  for (const [id, pulse] of usedPulses) {
    index.pulse.set(id, variables.length);
    variables.push({ kind: 'pulse', id, lo: pairFrac(pulse.ref.lo), hi: pairFrac(pulse.ref.hi) });
  }
  for (const [key, run] of usedRuns) {
    const box = boxes.get(key);
    index.offset.set(key, variables.length);
    variables.push({ kind: 'offset', id: key, lo: box.lo, hi: box.hi });
    index.rate.set(key, variables.length);
    variables.push({
      kind: 'rate',
      id: key,
      lo: pairFrac(run.drift.lo),
      hi: pairFrac(run.drift.hi),
    });
  }

  const rows = [];
  for (const link of links) {
    const { event, pulse } = link;
    const delayIndex = variables.length;
    variables.push({
      kind: 'delay',
      id: `${event.display}→${pulse.id}`,
      lo: pairFrac(event.lag.lo),
      hi: pairFrac(event.lag.hi),
    });
    index.delay.set(event.ordinal, delayIndex);

    let row = expr(F0);
    row = addExpr(row, term(index.offset.get(event.runKey), F1));
    row = addExpr(row, term(index.rate.get(event.runKey), pairFrac(R(event.ticks))));
    row = addExpr(row, term(index.pulse.get(pulse.id), new Frac(-1n)));
    row = addExpr(row, term(delayIndex, new Frac(-1n)));
    rows.push({ expr: row, sense: '=', rhs: F0 });
  }

  return {
    status: 'ok',
    variables,
    rows,
    index,
    usedRuns,
    usedPulses,
    links,
    normalized,
  };
}

/** Human-readable form of a set of anchor links. */
export function describeHypothesis(links) {
  return links
    .map(link => `${link.event.id}→${link.pulse.id}`)
    .join(', ') || '无锚（只有各自本机的记录）';
}

export function eventExpression(model, event) {
  if (!model.usedRuns.has(event.runKey)) return null;
  return addExpr(
    term(model.index.offset.get(event.runKey), F1),
    term(model.index.rate.get(event.runKey), pairFrac(R(event.ticks))),
  );
}

/** Maximise an expression over the model. Returns null when infeasible. */
function maximise(model, expression) {
  const result = solveBounded(model.variables, model.rows, expression);
  if (result.status === 'optimal') return { value: result.value, assignment: result.assignments };
  if (result.status === 'infeasible') return { infeasible: true };
  throw new Error('有界模型意外无界');
}

/** Joint range of one event over the feasible set, or null if unanchored. */
export function eventRange(model, event) {
  const expression = eventExpression(model, event);
  if (!expression) return null;
  const high = maximise(model, expression);
  if (!high || high.infeasible) return { infeasible: true };
  const low = maximise(model, scaleExpr(expression, new Frac(-1n)));
  if (!low || low.infeasible) return { infeasible: true };
  return {
    lo: low.value.neg(),
    hi: high.value,
    highAssignment: high.assignment,
    lowAssignment: low.assignment,
    expression,
  };
}

/**
 * Joint range of (tA - tB) over the feasible set.
 * Returns { lo, hi, witnesses } or null when either run is unanchored (then the
 * difference is genuinely unbounded, not merely wide).
 */
export function gapRange(model, eventA, eventB) {
  const a = eventExpression(model, eventA);
  const b = eventExpression(model, eventB);
  if (!a || !b) return null;

  const gap = addExpr(a, b, new Frac(-1n));
  const high = maximise(model, gap);
  if (!high || high.infeasible) return { infeasible: true };
  const low = maximise(model, scaleExpr(gap, new Frac(-1n)));
  if (!low || low.infeasible) return { infeasible: true };
  return {
    lo: low.value.neg(),
    hi: high.value,
    highWitness: high.assignment,
    lowWitness: low.assignment,
  };
}

/** Sign verdict of a feasible gap interval (gap = tA - tB). */
export function verdictOfGap(gap) {
  if (!gap) return 'unordered';
  if (gap.hi.lt(F0)) return 'before';
  if (gap.lo.gt(F0)) return 'after';
  if (gap.lo.isZero() && gap.hi.isZero()) return 'coincident';
  return 'unordered';
}

/** Union of feasible gap intervals; null (unbounded) wins. */
export function unionRanges(ranges) {
  if (ranges.length === 0) return undefined;
  if (ranges.some(range => range === null)) return null;
  let lo = ranges[0].lo;
  let hi = ranges[0].hi;
  for (const range of ranges.slice(1)) {
    if (range.lo.lt(lo)) lo = range.lo;
    if (range.hi.gt(hi)) hi = range.hi;
  }
  return { lo, hi };
}
