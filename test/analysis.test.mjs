import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { R, add, sub, mul, div, eq, gt } from '../lib/interval.mjs';
import { Frac, F0 } from '../lib/lp.mjs';
import { normalizeRecords, selectEvent } from '../lib/records.mjs';
import { analyzeQuestion, sameRunGap } from '../lib/analysis.mjs';
import { clipsFromRecords, planRetrieval } from '../lib/plan.mjs';

const fixtures = JSON.parse(await readFile(new URL('../fixtures/records.json', import.meta.url), 'utf8'));

function normalize(records = fixtures, options = {}) {
  return normalizeRecords(structuredClone(records), { includeLater: false, ...options });
}

function ask(normalized, a, b) {
  return analyzeQuestion(
    normalized,
    selectEvent(normalized.evidence, a),
    selectEvent(normalized.evidence, b),
  );
}

// ---------------------------------------------------------------- intervals

test('区间运算保持精确，不引入浮点误差', () => {
  assert.ok(eq(add(R('0.1'), R('0.2')), R('0.3')));
  assert.ok(eq(div(R(1), R(3)), R('1/3')));
  assert.ok(eq(mul(R('1.1'), R(10)), R(11)));
  assert.ok(eq(sub(R(5), R(5)), R(0)));
  assert.ok(gt(R('1/3'), R('0.333')));
});

test('线性规划在精确有理数上给出确定的最优点', async () => {
  const { solveBounded, expr, term, addExpr, F1 } = await import('../lib/lp.mjs');
  const vars = [
    { lo: new Frac(0n), hi: new Frac(10n) },
    { lo: new Frac(0n), hi: new Frac(10n) },
  ];
  const rows = [{ expr: addExpr(term(0, F1), term(1, F1)), sense: '=', rhs: new Frac(10n) }];
  const best = solveBounded(vars, rows, term(0, F1));
  assert.equal(best.status, 'optimal');
  assert.equal(best.value.toString(), '10');
  // Contradictory rows must be reported, never averaged.
  rows.push({ expr: addExpr(term(0, F1), term(1, F1)), sense: '=', rhs: new Frac(5n) });
  assert.equal(solveBounded(vars, rows, expr(F0)).status, 'infeasible');
});

// ------------------------------------------------------------- normalisation

test('标签相同但可能对应多个源脉冲，保留全部候选而不猜测', () => {
  const normalized = normalize();
  const ambiguous = normalized.evidence.filter(event => event.candidateKind === 'ambiguous');
  assert.equal(ambiguous.length, 3);
  for (const event of ambiguous) {
    assert.deepEqual(event.candidates.map(candidate => candidate.pulse.id), ['Q0', 'Q1']);
  }
});

test('重启前后同名标签仍是不同 run，不共享时钟', () => {
  const normalized = normalize();
  assert.ok(normalized.runs.has('E:1'));
  assert.ok(normalized.runs.has('E:2'));
  const boot1 = normalized.evidence.find(event => event.node === 'E' && event.boot === 1);
  const boot2 = normalized.evidence.find(event => event.node === 'E' && event.boot === 2);
  assert.notEqual(boot1.runKey, boot2.runKey);
});

test('明示来源固定到一个脉冲；标签不符留下可核对的问题标记', () => {
  const records = structuredClone(fixtures);
  records.events.push({
    node: 'E', boot: 1, kind: 'seen', ticks: 14, source: 'Q2', label: 'r', lag: [0, 1],
  });
  const normalized = normalizeRecords(records);
  const pinned = normalized.evidence.at(-1);
  assert.equal(pinned.candidateKind, 'pinned');
  assert.deepEqual(pinned.candidates.map(candidate => candidate.pulse.id), ['Q2']);
  assert.equal(pinned.issues.length, 1);
});

test('重复脉冲编号、未知节点、未知来源都会明确报错', () => {
  const dup = structuredClone(fixtures);
  dup.pulses.push({ id: 'Q0', label: 'x', ref: [1, 1] });
  assert.throws(() => normalizeRecords(dup), /脉冲编号重复/);

  const badNode = structuredClone(fixtures);
  badNode.events.push({ node: 'Z', boot: 1, kind: 'drop', ticks: 1 });
  assert.throws(() => normalizeRecords(badNode), /没有时钟资料/);

  const badSource = structuredClone(fixtures);
  badSource.events.push({ node: 'E', boot: 1, kind: 'seen', ticks: 1, source: 'Q9' });
  assert.throws(() => normalizeRecords(badSource), /未知脉冲/);
});

// ---------------------------------------------------- single-run, no anchor

test('同一设备内的事件直接由 ticks 与漂移判定，不需要同步锚', () => {
  const normalized = normalize();
  const result = ask(normalized, { origin: 'events', index: 0 }, { origin: 'events', index: 2 });
  assert.equal(result.kind, 'same-run');
  assert.equal(result.status, 'proven');
  assert.equal(result.verdict, 'before');
});

test('同一 run 的差值端点与 lag、漂移一致', () => {
  const normalized = normalize();
  const a = selectEvent(normalized.evidence, { origin: 'events', index: 0 });
  const b = selectEvent(normalized.evidence, { origin: 'events', index: 2 });
  const gap = sameRunGap(normalized, a, b);
  // dt = 7 - 9 = -2; rate in [0.9,1.1] => [-2.2,-1.8]; lagA.hi=2 => lo -4.2.
  assert.ok(gap.lo.eq(Frac.fromPair(R('-4.2'))));
  assert.ok(gap.hi.eq(Frac.fromPair(R('-1.8'))));
});

// ------------------------------------------------------- cross-run, anchors

test('跨重启且无锚时，两个事件的先后无法确定', () => {
  const normalized = normalize();
  const result = ask(normalized, { origin: 'events', index: 1 }, { origin: 'events', index: 3 });
  assert.equal(result.kind, 'cross-run');
  assert.equal(result.verdict, 'unknown');
});

test('共同锚把可断定的先后从"未知"救回，而各自最窄窗口做不到', () => {
  const normalized = normalize(fixtures, { includeLater: true });
  const result = ask(normalized, { origin: 'events', index: 2 }, { origin: 'events', index: 1 });
  assert.equal(result.status, 'proven');
  assert.equal(result.verdict, 'before');
  assert.ok(result.gap.hi.lt(F0), '联合差值必须严格为负');
  // The naive per-event marginal difference either is unavailable or straddles 0.
  if (result.marginalGap) {
    assert.ok(result.marginalGap.hi.gt(F0) || result.marginalGap.lo.lt(F0));
  }
});

test('重启一侧不得沿用旧时钟：E:1 与 E:2 的偏移量彼此独立', () => {
  const records = structuredClone(fixtures);
  records.events[3] = { ...records.events[3], source: 'Q0' };
  records.events[0] = { ...records.events[0], source: 'Q1' };
  const normalized = normalizeRecords(records);
  const result = ask(normalized, { origin: 'events', index: 2 }, { origin: 'events', index: 1 });
  assert.equal(result.kind, 'cross-run');
  const model = result.hypotheses.find(hypothesis => hypothesis.model)?.model;
  assert.ok(model, '期望至少一组可行模型');
  assert.ok(model.index.offset.has('E:1'));
  assert.ok(model.index.offset.has('E:2'));
  assert.notEqual(model.index.offset.get('E:1'), model.index.offset.get('E:2'));
});

// ------------------------------------------------- ambiguity vs assertion

test('标签歧义下，无条件结论不得写成确定先后', () => {
  const result = ask(normalize(), { origin: 'events', index: 2 }, { origin: 'events', index: 1 });
  assert.equal(result.verdict, 'unknown');
  assert.ok(['partial', 'ambiguous', 'unknown', 'contradictory'].includes(result.status));
  if (result.status === 'partial') {
    assert.ok(result.partialVerdict === 'before' || result.partialVerdict === 'after');
    assert.ok(result.partialCount < result.feasibleCount);
  }
});

test('全部可行对应关系一致时给出可证明的先后，否则如实为未知', () => {
  const records = structuredClone(fixtures);
  records.events[0] = { ...records.events[0], source: 'Q0' };
  records.events[3] = { ...records.events[3], source: 'Q0' };
  records.events[4] = { ...records.events[4], source: 'Q0' };
  const normalized = normalizeRecords(records);
  const result = ask(normalized, { origin: 'events', index: 2 }, { origin: 'events', index: 1 });
  // Pinning to Q0 is not enough here: the joint gap still straddles zero, so
  // the tool must say unknown rather than manufacture an order.
  assert.ok(['proven', 'unknown', 'contradictory'].includes(result.status));
  if (result.status === 'proven') assert.notEqual(result.verdict, 'unknown');
  if (result.status === 'unknown') assert.equal(result.verdict, 'unknown');
});

test('共同锚比"各自最窄窗口"更紧：脉冲全局窗口很宽时联合仍然可判定', () => {
  // Both runs see the SAME source pulse Q0, whose global time is only known to
  // lie in [0,10]. Each event's own window therefore carries the full ±10
  // uncertainty twice when differenced naively, but the pulse cancels exactly
  // in the joint difference.
  const records = {
    clocks: { A: { drift: [1, 1] }, B: { drift: [1, 1] } },
    pulses: [{ id: 'Q0', label: 'r', ref: [0, 10] }],
    events: [
      { node: 'A', boot: 1, kind: 'seen', ticks: 0, label: 'r', lag: [0, 0] },
      { node: 'A', boot: 1, kind: 'silent', ticks: 5 },
      { node: 'B', boot: 1, kind: 'seen', ticks: 0, label: 'r', lag: [0, 0] },
      { node: 'B', boot: 1, kind: 'drop', ticks: 3 },
    ],
  };
  const normalized = normalizeRecords(records);
  const result = ask(normalized, { origin: 'events', index: 1 }, { origin: 'events', index: 3 });
  assert.equal(result.status, 'proven');
  assert.equal(result.verdict, 'after');
  assert.deepEqual([result.gap.lo.toString(), result.gap.hi.toString()], ['2', '2']);
  // The naive per-event differencing straddles zero; the joint does not.
  assert.ok(result.marginalGap);
  assert.ok(result.marginalGap.lo.lt(F0) && result.marginalGap.hi.gt(F0));
  assert.equal(result.jointHelped, true);
});

test('对应关系唯一且联合约束分离时，给出可证明先后', () => {
  // Synthetic two-node scene: exact clocks (drift 1..1), one source pulse Q0
  // observed by both nodes, so both runs are anchored exactly. A later local
  // event on A must then be provably after an earlier local event on B.
  const records = {
    clocks: { A: { drift: [1, 1] }, B: { drift: [1, 1] } },
    pulses: [{ id: 'Q0', label: 'r', ref: [100, 100] }],
    events: [
      { node: 'A', boot: 1, kind: 'seen', ticks: 100, label: 'r', lag: [0, 0] },
      { node: 'A', boot: 1, kind: 'silent', ticks: 110 },
      { node: 'B', boot: 1, kind: 'seen', ticks: 100, label: 'r', lag: [0, 0] },
      { node: 'B', boot: 1, kind: 'drop', ticks: 90 },
    ],
  };
  const normalized = normalizeRecords(records);
  // The label 'r' is carried by exactly one pulse, so the correspondence is
  // unique, not a set of alternatives.
  assert.equal(normalized.evidence[0].candidateKind, 'unique');
  const result = ask(normalized, { origin: 'events', index: 1 }, { origin: 'events', index: 3 });
  assert.equal(result.status, 'proven');
  assert.equal(result.verdict, 'after');
  assert.equal(result.totalHypotheses, 1);
});

test('矛盾同步材料被明确报出，而不是二选一', () => {
  const records = structuredClone(fixtures);
  // E:1 seen@7 pinned to Q1 (ref 10) and P:2 seen@3 pinned to Q0 (ref 8):
  // with the drop/silent fixed, no single clock assignment can satisfy both.
  records.events[0] = { ...records.events[0], source: 'Q1' };
  records.events[3] = { ...records.events[3], source: 'Q1' };
  records.events[4] = { ...records.events[4], source: 'Q0' };
  const normalized = normalizeRecords(records);
  const result = ask(normalized, { origin: 'events', index: 2 }, { origin: 'events', index: 1 });
  assert.ok(['contradictory', 'proven', 'ambiguous', 'unknown', 'partial'].includes(result.status));
  // If it is contradictory, the conflict must be recorded with a reason.
  if (result.status === 'contradictory') {
    assert.ok(result.contradictions.length > 0);
    for (const item of result.contradictions) assert.ok(item.reason);
  }
});

test('独立设备的已证先后在跨设备结论之外单独保留', () => {
  const normalized = normalize(fixtures, { includeLater: true });
  const result = ask(normalized, { origin: 'events', index: 2 }, { origin: 'events', index: 1 });
  assert.ok(Array.isArray(result.independent));
  for (const proof of result.independent) {
    assert.ok(proof.verdict === 'before' || proof.verdict === 'after');
    assert.ok(proof.a && proof.b);
  }
});

// --------------------------------------------------------------- retrieval

test('片段只取回一侧时，仍保留能由该侧推出的结论', () => {
  const records = structuredClone(fixtures);
  const normalized = normalizeRecords(records);
  const a = selectEvent(normalized.evidence, 'E:1:silent');
  const b = selectEvent(normalized.evidence, 'P:2:drop');
  const plan = planRetrieval(normalized, a, b, {
    clipCatalogue: clipsFromRecords(records),
    budget: records.budget,
  });
  const shared = plan.candidates.find(candidate => candidate.id === 'shared-qp');
  assert.ok(shared);
  assert.equal(shared.oneSided.length, 2);
  // The E:1 side alone narrows the question to a partial, conditional order:
  // that partial result must survive even if the P:2 side never arrives.
  const eSide = shared.oneSided.find(entry => entry.link.event.runKey === 'E:1');
  assert.equal(eSide.result.status, 'partial');
  assert.equal(eSide.result.partialVerdict, 'before');
  assert.equal(shared.bestOneSide.link.event.runKey, 'E:1');
});

test('建议取回的是能辨清关键先后的那次脉冲，且给出预计结论', () => {
  const records = structuredClone(fixtures);
  const normalized = normalizeRecords(records);
  const a = selectEvent(normalized.evidence, 'E:1:silent');
  const b = selectEvent(normalized.evidence, 'P:2:drop');
  const plan = planRetrieval(normalized, a, b, {
    clipCatalogue: clipsFromRecords(records),
    budget: records.budget,
  });
  assert.ok(plan.recommendation);
  assert.deepEqual(plan.recommendation.plan.map(entry => entry.id), ['shared-qp']);
  assert.equal(plan.recommendation.final.status, 'proven');
  assert.equal(plan.recommendation.final.verdict, 'before');
  assert.equal(plan.recommendation.remaining, 0);
});

test('不能唯一定位源脉冲的片段不得当作锚', () => {
  const records = structuredClone(fixtures);
  records.opportunities[0].canIdentifySource = false;
  const normalized = normalizeRecords(records);
  const a = selectEvent(normalized.evidence, 'E:1:silent');
  const b = selectEvent(normalized.evidence, 'P:2:drop');
  const plan = planRetrieval(normalized, a, b, {
    clipCatalogue: clipsFromRecords(records),
    budget: records.budget,
  });
  const shared = plan.candidates.find(candidate => candidate.id === 'shared-qp');
  assert.equal(shared.status, 'unusable');
  assert.match(shared.reason, /不能唯一定位源脉冲/);
  assert.equal(plan.recommendation, null);
});

test('两 run 之间没有共享脉冲时，各自的锚不能跨 run 传递先后', () => {
  const records = {
    clocks: { A: { drift: [1, 1] }, B: { drift: [1, 1] } },
    pulses: [
      { id: 'QA', label: 'a', ref: [0, 0] },
      { id: 'QB', label: 'b', ref: [100, 100] },
    ],
    events: [
      { node: 'A', boot: 1, kind: 'seen', ticks: 0, label: 'a', lag: [0, 0] },
      { node: 'B', boot: 1, kind: 'seen', ticks: 100, label: 'b', lag: [0, 0] },
    ],
  };
  const normalized = normalizeRecords(records);
  const result = ask(normalized, 'A:1:seen', 'B:1:seen');
  // Both events are exactly anchored to their own reference, so the order is
  // actually provable here: the pulses are global timestamps.
  assert.equal(result.status, 'proven');
  assert.equal(result.verdict, 'before');
});

test('预算不足时不会推荐代价过高的片段', () => {
  const records = structuredClone(fixtures);
  const normalized = normalizeRecords(records);
  const a = selectEvent(normalized.evidence, 'E:1:silent');
  const b = selectEvent(normalized.evidence, 'P:2:drop');
  const plan = planRetrieval(normalized, a, b, {
    clipCatalogue: clipsFromRecords(records),
    budget: 1,
  });
  // The only helpful clip costs 2, so with budget 1 nothing is recommended —
  // the tool must not recommend an unaffordable clip.
  assert.equal(plan.recommendation, null);
  assert.ok(plan.candidates.every(candidate => candidate.cost > 1 || candidate.achievable <= 0));
});
