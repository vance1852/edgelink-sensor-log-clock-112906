// Retrieval planning and provenance archiving.
//
// The workshop can only pull a few independent synchronisation-recorder clips
// next round. A clip naming a pulse on one or both sides lets us *pin* those
// marks to that pulse (a proven anchor) instead of leaving the label ambiguous.
// This module scores clips by whether pinning them changes the verdict on a
// question: proven > partial > still unknown > contradiction.
//
// Saving must be possible even when a clip only delivers one side, so each
// plan is scored under both "both sides delivered" and "one side delivered"
// and the one-sided outcome is reported as its own achievable result.

import { analyzeQuestion, VERDICT_TEXT } from './analysis.mjs';
import { R } from './interval.mjs';
import { Frac } from './lp.mjs';

const pairFrac = pair => Frac.fromPair(pair);

/**
 * Turn the workshop's retrieval hints into concrete clips.
 *
 * A hint (`opportunities`) names a source pulse and the boots a recorder might
 * have caught; the concrete responses come from records that already carry an
 * explicit `source` (the fixture's `later` pool), or from `responses` written
 * directly on the hint. Only responses actually on offer are used; a hint that
 * resolves to nothing usable is kept as unusable so the field can see why.
 */
export function clipsFromRecords(records) {
  const pool = [];
  for (const [index, record] of (records.later ?? []).entries()) {
    if (record && record.node && record.source && Number.isSafeInteger(record.ticks)) {
      pool.push({ ...record, poolId: `later[${index}]` });
    }
  }
  const clips = [];
  for (const [index, hint] of (records.opportunities ?? []).entries()) {
    const id = hint.id ?? `opportunity[${index}]`;
    const boots = new Set(hint.boots ?? []);
    const responses = (hint.responses ?? pool.filter(
      record => record.source === hint.source && boots.has(`${record.node}:${record.boot}`),
    )).map(record => ({
      node: record.node,
      boot: record.boot,
      ticks: record.ticks,
      lag: record.lag,
      pulse: record.source ?? record.pulse,
      poolId: record.poolId,
    }));
    clips.push({
      id,
      cost: hint.cost ?? 0,
      canIdentifySource: hint.canIdentifySource !== false,
      source: hint.source,
      boots: [...boots],
      responses,
    });
  }
  if (Array.isArray(records.clips)) {
    for (const clip of records.clips) clips.push(clip);
  }
  return clips;
}

function clipLinks(normalized, clip) {
  const links = [];
  const warnings = [];
  const byRun = new Map();
  if (clip.canIdentifySource === false) {
    warnings.push(`片段 ${clip.id} 不能唯一定位源脉冲，不能作为锚`);
    return { links, warnings };
  }
  for (const response of clip.responses ?? []) {
    const pulse = normalized.pulses.get(response.pulse);
    if (!pulse) {
      warnings.push(`片段 ${clip.id} 指向未知脉冲 ${response.pulse}`);
      continue;
    }
    if (!Number.isSafeInteger(response.ticks)) {
      warnings.push(`片段 ${clip.id} 的 ${response.node}:${response.boot} 缺少有效 ticks`);
      continue;
    }
    if (!Number.isSafeInteger(response.boot)) {
      warnings.push(`片段 ${clip.id} 的 ${response.node} 缺少有效 boot`);
      continue;
    }
    const runKey = `${response.node}:${response.boot}`;
    if (!normalized.runs.has(runKey)) {
      warnings.push(`片段 ${clip.id} 引用了没有本地记录的 run ${runKey}`);
      continue;
    }
    if (byRun.has(runKey)) {
      warnings.push(`片段 ${clip.id} 在 ${runKey} 上重复出现`);
      continue;
    }
    byRun.set(runKey, true);
    // A recorder response is itself an observation: the pulse was seen at that
    // local tick, with the same lag semantics as a device `seen` line.
    const lag = Array.isArray(response.lag)
      ? { lo: R(response.lag[0]), hi: R(response.lag[1]) }
      : { lo: R(0), hi: R(0) };
    links.push({
      synthetic: true,
      pulse,
      response,
      event: {
        id: `clip:${clip.id}:${runKey}`,
        display: `${runKey}:clip@${response.ticks}[${response.pulse}]`,
        runKey,
        node: response.node,
        boot: response.boot,
        ticks: response.ticks,
        kind: 'seen',
        lag,
      },
    });
  }
  return { links, warnings };
}

/** Ranking so more decisive outcomes sort first. */
const RANK = {
  proven: 4,
  partial: 3,
  unknown: 2,
  contradictory: 1,
};

function outcomeLabel(status) {
  return {
    proven: '可证明',
    partial: '部分可证',
    unknown: '仍无法排序',
    contradictory: '造成矛盾',
  }[status] ?? status;
}

const decisiveVerdict = verdict =>
  verdict === 'before' || verdict === 'after' || verdict === 'coincident';

/** A flip is a decisive ordering replaced by the opposite decisive ordering. */
function isFlip(before, after) {
  return decisiveVerdict(before) && decisiveVerdict(after) && before !== after;
}

/**
 * Evaluate one question against every offered clip, alone and combined.
 * `opportunities` in the data are hints from the workshop; `recordings` are the
 * concrete clips on offer (each with an id, cost and the sides it can return).
 */
export function planRetrieval(normalized, eventA, eventB, {
  clipCatalogue = [],
  budget = null,
  base = null,
} = {}) {
  const baseline = base ?? analyzeQuestion(normalized, eventA, eventB);
  const candidates = [];

  for (const clip of clipCatalogue) {
    const { links, warnings } = clipLinks(normalized, clip);
    if (links.length === 0) {
      candidates.push({
        id: clip.id,
        cost: clip.cost ?? 0,
        status: 'unusable',
        reason: warnings.join('；') || '没有可用的响应',
        warnings,
      });
      continue;
    }
    const both = analyzeQuestion(normalized, eventA, eventB, { extraLinks: links });
    // A two-sided clip whose label reuse is narrowed by *this* clip's own
    // evidence is progress even when the overall status rank is unchanged.
    const refined = both.status === baseline.status && both.verdict === baseline.verdict &&
      both.totalHypotheses < baseline.totalHypotheses;
    // One-sided delivery: only one response of the clip, as if the other were
    // lost in transit. Its result must stand on that side alone.
    const oneSided = [];
    for (const link of links) {
      const single = analyzeQuestion(normalized, eventA, eventB, { extraLinks: [link] });
      oneSided.push({
        link,
        result: single,
        gain: changedFromBaseline(baseline, single),
        flip: isFlip(baseline.verdict, single.verdict) ? single.verdict : null,
      });
    }
    const bestSingle = oneSided.reduce((best, entry) => {
      if (!best) return entry;
      const rank = result => RANK[result.status] ?? 0;
      if (rank(entry.result) !== rank(best.result)) {
        return rank(entry.result) > rank(best.result) ? entry : best;
      }
      // At equal certainty prefer a one-sided result that changes the
      // conclusion over one that does not.
      const flipped = result => (result.verdict !== baseline.verdict ? 1 : 0);
      if (flipped(entry.result) !== flipped(best.result)) {
        return flipped(entry.result) > flipped(best.result) ? entry : best;
      }
      return entry.gain > best.gain ? entry : best;
    }, null);

    const gainBoth = changedFromBaseline(baseline, both);
    // What the workshop can realistically hope for if only one side arrives.
    const bothFlip = isFlip(baseline.verdict, both.verdict);
    const oneFlip = !!bestSingle?.flip;
    let achievable = Math.max(gainBoth, bestSingle?.gain ?? 0);
    if (bothFlip) achievable = Math.max(achievable, 2);
    if (oneFlip) achievable = Math.max(achievable, 2);
    if (refined) achievable = Math.max(achievable, 0.5);

    candidates.push({
      id: clip.id,
      cost: clip.cost ?? 0,
      status: 'usable',
      both,
      oneSided,
      bestOneSide: bestSingle,
      gain: gainBoth,
      refined,
      achievable,
      warnings,
      links: links.map(link => ({ runKey: link.event.runKey, pulse: link.pulse.id })),
    });
  }

  const improved = candidates
    .filter(candidate => candidate.status === 'usable' && candidate.achievable > 0)
    .sort((a, b) =>
      b.achievable - a.achievable ||
      b.gain - a.gain ||
      a.cost - b.cost ||
      a.id.localeCompare(b.id));

  const affordable = budget === null
    ? improved
    : improved.filter(candidate => candidate.cost <= budget);

  // Combined plan: greedily take improved clips while budget and joint gain
  // continue to improve, re-analysing after each addition.
  const plan = [];
  let accumulated = baseline;
  let spent = 0;
  for (const candidate of affordable) {
    if (budget !== null && spent + candidate.cost > budget) continue;
    const links = candidate.links.flatMap(entry => {
      const clip = clipCatalogue.find(item => item.id === candidate.id);
      return clipLinks(normalized, clip).links;
    });
    const already = new Set(plan.flatMap(entry => entry.links));
    const fresh = links.filter(link => !already.has(link.event.runKey));
    if (fresh.length === 0) continue;
    const combined = analyzeQuestion(normalized, eventA, eventB, { extraLinks: fresh });
    const gain = changedFromBaseline(accumulated, combined);
    const flipped = isFlip(accumulated.verdict, combined.verdict);
    if (gain <= 0 && !flipped && plan.length > 0) continue;
    plan.push({
      id: candidate.id,
      cost: candidate.cost,
      result: combined,
      gain,
      flipped,
      links: fresh.map(link => link.event.runKey),
    });
    accumulated = combined;
    spent += candidate.cost;
  }

  const recommendation = affordable.length === 0
    ? null
    : {
      primary: affordable[0],
      plan,
      final: accumulated,
      conclusionChanged: isFlip(baseline.verdict, accumulated.verdict),
      remaining: budget === null ? null : budget - spent,
    };

  return {
    baseline,
    candidates,
    recommendation,
    budget,
  };
}

function changedFromBaseline(baseline, next) {
  const rankA = RANK[baseline.status] ?? 0;
  const rankB = RANK[next.status] ?? 0;
  // Certainty is the primary axis. A narrower range with a worse status is not
  // progress, so rank differences win outright.
  if (rankB !== rankA) return rankB - rankA;
  // Same certainty: only a strictly narrower joint range is a gain, and only
  // when the direction does not flip (a flip at equal certainty is a changed
  // conclusion, reported separately, not an improvement).
  if (baseline.verdict === next.verdict && baseline.gap && next.gap) {
    const loShrank = next.gap.lo.gte(baseline.gap.lo) && !next.gap.lo.eq(baseline.gap.lo);
    const hiShrank = next.gap.hi.lte(baseline.gap.hi) && !next.gap.hi.eq(baseline.gap.hi);
    if (loShrank && hiShrank) return 1;
  }
  return 0;
}

/** Human-readable retrieval brief for the field. */
export function describePlan(plan) {
  const lines = [];
  lines.push('基线结论：' + VERDICT_TEXT[plan.baseline.verdict] +
    `（状态 ${outcomeLabel(plan.baseline.status)}）`);
  lines.push('');
  for (const candidate of plan.candidates) {
    if (candidate.status === 'unusable') {
      lines.push(`- ${candidate.id}：不可用（${candidate.reason}）`);
      continue;
    }
    const both = candidate.both;
    const one = candidate.bestOneSide;
    const baselineDecisive = decisiveVerdict(plan.baseline.verdict);
    const describe = result => {
      if (isFlip(plan.baseline.verdict, result.verdict)) {
        return `${outcomeLabel(result.status)}，并推翻基线：${VERDICT_TEXT[result.verdict]}`;
      }
      if (decisiveVerdict(result.verdict)) {
        return baselineDecisive
          ? `${outcomeLabel(result.status)}，仍为 ${VERDICT_TEXT[result.verdict]}`
          : `${outcomeLabel(result.status)}，可得 ${VERDICT_TEXT[result.verdict]}`;
      }
      if (result.partialVerdict && decisiveVerdict(result.partialVerdict)) {
        return `${outcomeLabel(result.status)}，` +
          `在 ${result.partialCount}/${result.feasibleCount} 组对应关系下可得 ${VERDICT_TEXT[result.partialVerdict]}`;
      }
      return `${outcomeLabel(result.status)}，无确定先后`;
    };
    lines.push(
      `- ${candidate.id}（代价 ${candidate.cost}）：两侧都取回 → ${describe(both)}` +
      `；只取到 ${one.link.event.runKey} 一侧 → ${describe(one.result)}`,
    );
    if (candidate.achievable <= 0) lines.push('  对当前关键先后没有帮助，可不取。');
  }
  if (plan.recommendation) {
    lines.push('');
    lines.push('建议取回：' + (plan.recommendation.plan.map(entry => entry.id).join('、') || '（无需再取）') +
      (plan.recommendation.remaining === null ? '' : `（余量 ${plan.recommendation.remaining}）`));
    lines.push('预计结论：' + VERDICT_TEXT[plan.recommendation.final.verdict] +
      `（状态 ${outcomeLabel(plan.recommendation.final.status)}` +
      (plan.recommendation.conclusionChanged ? '，与基线相反' : '') + '）');
    for (const entry of plan.recommendation.plan) {
      if (entry.flipped) {
        lines.push(`  注意：取回 ${entry.id} 后结论由「${VERDICT_TEXT[plan.baseline.verdict]}」变为「${VERDICT_TEXT[entry.result.verdict]}」。`);
      }
    }
  } else {
    lines.push('');
    lines.push('现有候选片段都无法改变这个关键先后。');
  }
  return lines.join('\n');
}
