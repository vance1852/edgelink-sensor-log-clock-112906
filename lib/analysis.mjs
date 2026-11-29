// Question analysis over clock hypotheses.
//
// A question asks for the order of two events A and B. The answer is the sign
// of gap = tA - tB over *all* feasible clock hypotheses and clock assignments:
//
//   - every label correspondence is kept as an alternative, never guessed;
//   - a pulse is one shared variable, so runs that observed the same pulse are
//     coupled and their clocks cannot slide independently;
//   - the joint gap is optimised, not read off two separately narrowed windows.
//
// Events within one run are decided directly from ticks and drift, with no
// shared anchor required. Across runs the answer needs anchors, and the
// possibilities are reported rather than collapsed:
//
//   proven         every feasible correspondence agrees on the sign
//   ambiguous      feasible correspondences disagree on the sign (label reuse)
//   partial        only correspondences that leave a run unanchored remain,
//                  or the anchored ones agree but unanchored alternatives exist
//   unknown        no feasible correspondence decides the sign
//   contradictory  no correspondence is feasible at all (sync material
//                  conflicts), or an explicit sync link conflicts with the rest

import { R } from './interval.mjs';
import { Frac, F0 } from './lp.mjs';
import { buildModel, gapRange, eventRange, verdictOfGap, describeHypothesis } from './model.mjs';

const MAX_HYPOTHESES = 4096;

export const VERDICT_TEXT = {
  before: 'A 早于 B',
  after: 'A 晚于 B',
  coincident: '同时',
  unordered: '无法排序',
  unknown: '无法排序',
  contradictory: '证据互相矛盾',
};

const pairFrac = pair => Frac.fromPair(pair);

/** Runs coupled to `root` through any shared candidate pulse. */
function componentOf(normalized, rootRun) {
  const { evidence, runs } = normalized;
  const adjacency = new Map([...runs.keys()].map(key => [key, new Set()]));
  const carriers = evidence.filter(event => event.candidates.length > 0);
  for (let i = 0; i < carriers.length; i++) {
    for (let j = i + 1; j < carriers.length; j++) {
      const a = carriers[i];
      const b = carriers[j];
      if (a.runKey === b.runKey || !adjacency.has(a.runKey) || !adjacency.has(b.runKey)) continue;
      const shared = a.candidates.some(ca => b.candidates.some(cb => cb.pulse.id === ca.pulse.id));
      if (!shared) continue;
      adjacency.get(a.runKey).add(b.runKey);
      adjacency.get(b.runKey).add(a.runKey);
    }
  }
  const seen = new Set([rootRun]);
  const stack = [rootRun];
  while (stack.length) {
    const key = stack.pop();
    for (const next of adjacency.get(key) ?? []) {
      if (!seen.has(next)) { seen.add(next); stack.push(next); }
    }
  }
  return seen;
}

/** Correspondences for the runs that can affect this question. */
export function relevantHypotheses(normalized, questionRuns) {
  const relevantRuns = new Set();
  for (const run of questionRuns) {
    for (const key of componentOf(normalized, run)) relevantRuns.add(key);
  }
  const constrained = normalized.evidence.filter(
    event => event.candidates.length > 0 && relevantRuns.has(event.runKey),
  );
  let truncated = false;
  let hypotheses = [[]];
  for (const event of constrained) {
    const next = [];
    for (const hypothesis of hypotheses) {
      for (const candidate of event.candidates) {
        next.push([
          ...hypothesis,
          { event, pulse: candidate.pulse, provenance: candidate.provenance },
        ]);
      }
    }
    hypotheses = next;
    if (hypotheses.length > MAX_HYPOTHESES) {
      truncated = true;
      hypotheses = hypotheses.slice(0, MAX_HYPOTHESES);
    }
  }
  return { hypotheses, truncated, constrained, relevantRuns };
}

/**
 * Same-run gap, exact and anchor-free. gap = tA - tB.
 * A run's offset cancels; only the rate box and any lag remain.
 */
export function sameRunGap(normalized, eventA, eventB) {
  const run = normalized.runs.get(eventA.runKey);
  const dt = pairFrac(R(eventA.ticks)).sub(pairFrac(R(eventB.ticks)));
  const rateLo = pairFrac(run.drift.lo);
  const rateHi = pairFrac(run.drift.hi);
  const rateMin = dt.gte(F0) ? rateLo : rateHi;
  const rateMax = dt.gte(F0) ? rateHi : rateLo;
  const lagA = eventA.kind === 'seen' ? eventA.lag : { lo: R(0), hi: R(0) };
  const lagB = eventB.kind === 'seen' ? eventB.lag : { lo: R(0), hi: R(0) };
  // tA - tB = rate*dt - delayA + delayB
  const lo = rateMin.mul(dt).sub(pairFrac(lagA.hi)).add(pairFrac(lagB.lo));
  const hi = rateMax.mul(dt).sub(pairFrac(lagA.lo)).add(pairFrac(lagB.hi));
  return { lo, hi, dt, rateMin, rateMax };
}

function questionIdentity(eventA, eventB) {
  return {
    a: { id: eventA.id, key: eventA.key, display: eventA.display, runKey: eventA.runKey },
    b: { id: eventB.id, key: eventB.key, display: eventB.display, runKey: eventB.runKey },
  };
}

/** Merge per-hypothesis gap ranges: union, null if any is unbounded. */
function unionRanges(results) {
  let lo = null;
  let hi = null;
  let unbounded = false;
  for (const result of results) {
    if (!result.range) { unbounded = true; continue; }
    lo = lo === null || result.range.lo.lt(lo) ? result.range.lo : lo;
    hi = hi === null || result.range.hi.gt(hi) ? result.range.hi : hi;
  }
  return unbounded || lo === null ? null : { lo, hi };
}

/** Every same-run pair that is exactly ordered, used as anchor-free backing. */
export function sameRunProofs(normalized, runKeys) {
  const proofs = [];
  for (const key of runKeys) {
    const run = normalized.runs.get(key);
    if (!run) continue;
    for (const a of run.events) {
      for (const b of run.events) {
        // Report each unordered pair once, not both directions.
        if (a.ordinal >= b.ordinal) continue;
        const gap = sameRunGap(normalized, a, b);
        const verdict = verdictOfGap(gap);
        if (verdict === 'before' || verdict === 'after') {
          proofs.push({ a: a.display, b: b.display, verdict, gap });
        }
      }
    }
  }
  return proofs;
}

/**
 * Analyse one question.
 * `extraLinks` are corresponding links treated as established (delivered sync
 * clips or a counterfactual): each {event, pulse, provenance}.
 */
export function analyzeQuestion(normalized, eventA, eventB, { extraLinks = [] } = {}) {
  const question = questionIdentity(eventA, eventB);

  if (eventA.runKey === eventB.runKey) {
    const gap = sameRunGap(normalized, eventA, eventB);
    const verdict = verdictOfGap(gap);
    return {
      ...question,
      kind: 'same-run',
      status: verdict === 'unordered' ? 'unknown' : 'proven',
      verdict,
      partialVerdict: null,
      partialCount: 0,
      gap,
      marginalGap: gap,
      jointHelped: false,
      hypotheses: [{ links: [], feasible: true, anchored: true, range: gap, verdict }],
      contradictions: [],
      independent: [],
      feasibleCount: 1,
      anchoredCount: 1,
      totalHypotheses: 1,
      truncated: false,
      notes: ['同一 run 内用 ticks 与漂移许可直接判定，不依赖同步锚。'],
    };
  }

  const { hypotheses, truncated, relevantRuns } = relevantHypotheses(
    normalized,
    [eventA.runKey, eventB.runKey],
  );

  const usableExtra = extraLinks.filter(link => relevantRuns.has(link.event.runKey));
  const results = [];
  const contradictions = [];

  for (const hypothesis of hypotheses) {
    const links = [...hypothesis, ...usableExtra];
    // A hypothesis may itself be inconsistent (e.g. two labels force one run
    // to two pulses whose windows cannot both hold).
    const model = buildModel(normalized, links);
    if (model.status === 'no-anchors') {
      results.push({ links, feasible: true, anchored: false, range: null, verdict: 'unknown' });
      continue;
    }
    if (model.status === 'infeasible') {
      contradictions.push({ hypothesis, links, reason: '时钟或脉冲窗口互不相容' });
      results.push({ links, feasible: false, anchored: true, range: null });
      continue;
    }
    const gap = gapRange(model, eventA, eventB);
    if (!gap) {
      results.push({ links, feasible: true, anchored: false, range: null, verdict: 'unknown' });
      continue;
    }
    if (gap.infeasible) {
      contradictions.push({ hypothesis, links, reason: '联合约束无可行解' });
      results.push({ links, feasible: false, anchored: true, range: null });
      continue;
    }
    results.push({
      links,
      feasible: true,
      anchored: true,
      range: { lo: gap.lo, hi: gap.hi },
      verdict: verdictOfGap(gap),
      model,
      gap,
    });
  }

  return summarise(question, results, contradictions, {
    normalized,
    eventA,
    eventB,
    truncated,
    relevantRuns,
  });
}

function summarise(question, results, contradictions, context) {
  const feasible = results.filter(result => result.feasible);
  const anchored = feasible.filter(result => result.anchored && result.range);
  const unanchored = feasible.filter(result => !result.anchored || !result.range);

  if (feasible.length === 0) {
    return finish(question, {
      status: 'contradictory',
      verdict: 'contradictory',
      gap: null,
      results,
      contradictions,
      context,
      notes: ['所有可能的标记对应关系都不可行，同步材料互相矛盾。'],
    });
  }

  const decisive = anchored.filter(result => result.verdict !== 'unordered');
  const unorderedAnchored = anchored.filter(result => result.verdict === 'unordered');
  const verdictSet = new Set(decisive.map(result => result.verdict));
  const union = unionRanges(anchored);

  let status;
  let verdict;
  let partialVerdict = null;
  let partialCount = 0;
  const notes = [];

  if (verdictSet.size > 1) {
    status = 'ambiguous';
    verdict = 'unknown';
    notes.push('不同标记对应关系给出相反的先后，单看材料无法确定用的是哪次脉冲。');
  } else if (verdictSet.size === 1) {
    const only = [...verdictSet][0];
    if (unanchored.length > 0 || unorderedAnchored.length > 0) {
      // The unconditional conclusion is still "unknown": a subset of
      // correspondences agreeing is not the same as asserting the order.
      status = 'partial';
      verdict = 'unknown';
      partialVerdict = only;
      partialCount = decisive.length;
      notes.push(
        `在 ${decisive.length}/${feasible.length} 组对应关系下可判定为 ${VERDICT_TEXT[only]}；` +
        '其余对应关系没有锚或差值跨零，整体不足以断言。',
      );
    } else {
      status = 'proven';
      verdict = only;
    }
  } else {
    status = 'unknown';
    verdict = 'unknown';
    if (unanchored.length > 0) {
      notes.push('存在没有同步锚的对应关系，跨 run 差值无界。');
    } else {
      notes.push('所有可行对应关系下差值都跨零，无法排序。');
    }
  }

  if (contradictions.length > 0) {
    notes.push(`${contradictions.length} 组对应关系不可行；矛盾本身也是待补测的线索。`);
  }
  if (context.truncated) {
    notes.push(`对应关系组合超过 ${MAX_HYPOTHESES} 组，已截断；结论只在已枚举组合上成立。`);
  }

  // Naive comparison: each event's own projected window, then difference. This
  // is what a two-window eyeball would do. It ignores that two runs observing
  // the same pulse share one variable. Union the naive difference over every
  // anchored correspondence and compare it with the joint union.
  const marginals = [];
  for (const hypothesis of anchored) {
    if (!hypothesis.model) continue;
    const rangeA = eventRange(hypothesis.model, context.eventA);
    const rangeB = eventRange(hypothesis.model, context.eventB);
    if (rangeA && rangeB && !rangeA.infeasible && !rangeB.infeasible) {
      marginals.push({ lo: rangeA.lo.sub(rangeB.hi), hi: rangeA.hi.sub(rangeB.lo) });
    }
  }
  const marginal = unionRanges(marginals.map(range => ({ range })));

  return finish(question, {
    status,
    verdict,
    partialVerdict,
    partialCount,
    gap: union,
    marginalGap: marginal,
    jointHelped: marginal !== null && union !== null &&
      verdictOfGap(marginal) === 'unordered' && verdictOfGap(union) !== 'unordered',
    results,
    contradictions,
    context,
    notes,
  });
}

function finish(question, { status, verdict, partialVerdict = null, partialCount = 0, gap, marginalGap = null, jointHelped = false, results, contradictions, context, notes }) {
  const independent = sameRunProofs(context.normalized, context.relevantRuns);
  return {
    ...question,
    kind: 'cross-run',
    status,
    verdict,
    partialVerdict,
    partialCount,
    gap,
    marginalGap,
    jointHelped,
    hypotheses: results,
    contradictions,
    independent,
    feasibleCount: results.filter(result => result.feasible).length,
    anchoredCount: results.filter(result => result.feasible && result.anchored).length,
    totalHypotheses: results.length,
    truncated: context.truncated,
    notes,
  };
}

/** One-line plain-Chinese conclusion for the field sheet. */
export function explain(result) {
  const head = `${result.a.display} 相对 ${result.b.display}`;
  const verdictText = {
    before: 'A 早于 B',
    after: 'A 晚于 B',
    coincident: '两者同时',
    unordered: '无法排序',
    unknown: '无法排序',
    contradictory: '同步材料互相矛盾，无法给出先后',
  }[result.verdict];

  const decisive = verdict =>
    verdict === 'before' || verdict === 'after' || verdict === 'coincident';

  if (result.status === 'partial' && result.partialVerdict && decisive(result.partialVerdict)) {
    return `${head}：整体无法排序；但在 ${result.partialCount}/${result.feasibleCount} 组可锚定的标记对应关系下 ${VERDICT_TEXT[result.partialVerdict]}。`;
  }
  if (result.status === 'ambiguous') {
    return `${head}：无法排序（不同脉冲对应关系给出相反的先后）。`;
  }
  return `${head}：${verdictText}。`;
}

/** Serialisable view of each retained correspondence and its event range. */
export function hypothesisLines(result) {
  return (result.hypotheses ?? []).map(hypothesis => ({
    feasible: hypothesis.feasible,
    anchored: hypothesis.anchored,
    verdict: hypothesis.verdict ?? 'unknown',
    gap: hypothesis.range
      ? { lo: hypothesis.range.lo.toString(), hi: hypothesis.range.hi.toString() }
      : null,
    links: describeHypothesis(hypothesis.links ?? []),
  }));
}
