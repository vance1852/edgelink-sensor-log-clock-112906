// Normalisation and validation of the workshop record set. Everything after
// this point works on exact rationals and explicit run (node + boot) groups.
//
// A `drop`/`silent` line is the device's own statement, pinned to its tick and
// carrying no source pulse. Drift, offset and lag are applied by lib/model.mjs.

import { createHash } from 'node:crypto';
import { R, interval, gt } from './interval.mjs';

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

export function digestValue(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function fail(message) {
  throw new Error('记录不合规：' + message);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readPair(value, label) {
  if (!Array.isArray(value) || value.length !== 2) fail(label + ' 需要两个数的闭区间');
  if (!value.every(n => typeof n === 'number' && Number.isFinite(n))) {
    fail(label + ' 的两个端点需要有限数值');
  }
  const lo = R(value[0]);
  const hi = R(value[1]);
  if (gt(lo, hi)) fail(label + ' 的下界大于上界');
  return interval(lo, hi);
}

function readNonNegative(value, label) {
  if (value === undefined) return interval(R(0), R(0));
  const pair = readPair(value, label);
  if (gt(R(0), pair.lo)) fail(label + ' 不得为负');
  return pair;
}

function readTicks(value, label) {
  if (!Number.isSafeInteger(value)) fail(label + '.ticks 需要整数');
  return value;
}

/**
 * Normalise records without assuming anything about which pulse a label means.
 *
 * Time model:
 *   global(record) = offset[run] + rate[run] * ticks
 * where each run (node + boot) owns an independent offset and rate; a reboot
 * never inherits an earlier run's clock. `seen` records additionally carry a
 * `lag` bound: the local tick is the moment the pulse was *observed*, and the
 * source pulse happened between lag.lo and lag.hi earlier, so when that record
 * is matched to source pulse p the constraint is
 *   offset[run] + rate[run]*ticks - rho[p] ∈ lag.
 * That is the only way a mark becomes an anchor; an unmatched label is merely
 * a candidate correspondence and contributes no anchor of its own.
 *
 * A `drop`/`silent` line is the device's own statement and is pinned to its
 * tick; it carries no source.
 */
export function normalizeRecords(records, { includeLater = false, extras = [], recordsBytes = null } = {}) {
  if (!isObject(records)) fail('顶层需要对象');
  if (!isObject(records.clocks)) fail('缺少 clocks');
  if (!Array.isArray(records.pulses)) fail('缺少 pulses');
  if (!Array.isArray(records.events)) fail('缺少 events');

  const clocks = new Map();
  for (const [node, entry] of Object.entries(records.clocks)) {
    if (!isObject(entry)) fail(`clocks.${node} 需要对象`);
    const drift = readPair(entry.drift, `clocks.${node}.drift`);
    if (!gt(drift.lo, R(0))) fail(`clocks.${node}.drift 必须为正`);
    clocks.set(node, { drift });
  }

  const pulses = new Map();
  const pulseOrder = [];
  for (const [index, pulse] of records.pulses.entries()) {
    if (!isObject(pulse)) fail(`pulses[${index}] 需要对象`);
    if (typeof pulse.id !== 'string' || pulse.id === '') fail(`pulses[${index}].id 需要字符串`);
    if (pulses.has(pulse.id)) fail(`脉冲编号重复 ${pulse.id}`);
    if (typeof pulse.label !== 'string') fail(`pulses[${index}].label 需要字符串`);
    const entry = {
      id: pulse.id,
      label: pulse.label,
      ref: readPair(pulse.ref, `pulses[${index}].ref`),
      raw: pulse,
      digest: digestValue(pulse),
    };
    pulses.set(pulse.id, entry);
    pulseOrder.push(entry);
  }

  const source = records.events.map((record, index) => ({ origin: 'events', index, record }));
  if (records.later !== undefined && !Array.isArray(records.later)) fail('later 需要数组');
  if (includeLater) {
    for (const [index, record] of (records.later ?? []).entries()) {
      source.push({ origin: 'later', index, record });
    }
  }
  for (const extra of extras) {
    if (!isObject(extra) || !isObject(extra.record)) fail('附加记录需要 {origin,index,record}');
    source.push({ origin: String(extra.origin), index: extra.index, record: extra.record });
  }

  const evidence = [];
  const runs = new Map();
  for (const { origin, index, record } of source) {
    const label = `${origin}[${index}]`;
    if (!isObject(record)) fail(`${label} 需要对象`);
    if (typeof record.node !== 'string' || record.node === '') fail(`${label}.node 需要字符串`);
    const clock = clocks.get(record.node);
    if (!clock) fail(`${label} 的节点 ${record.node} 没有时钟资料`);
    if (!Number.isSafeInteger(record.boot)) fail(`${label}.boot 需要整数`);
    if (typeof record.kind !== 'string' || record.kind === '') fail(`${label}.kind 需要字符串`);
    readTicks(record.ticks, label);
    const seen = record.kind === 'seen';
    const lag = seen ? readNonNegative(record.lag, `${label}.lag`) : interval(R(0), R(0));
    if (record.source !== undefined && typeof record.source !== 'string') {
      fail(`${label}.source 需要字符串`);
    }
    if (record.label !== undefined && typeof record.label !== 'string') {
      fail(`${label}.label 需要字符串`);
    }
    if (seen && record.source !== undefined && !pulses.has(record.source)) {
      fail(`${label}.source 指向未知脉冲 ${record.source}`);
    }

    const tick = R(record.ticks);
    const anchor = seen ? interval(lag.lo, lag.hi) : interval(R(0), R(0));

    const runKey = `${record.node}:${record.boot}`;
    const event = {
      id: null, // filled once every event exists, so ids never collide
      origin,
      index,
      record,
      digest: digestValue(record),
      runKey,
      node: record.node,
      boot: record.boot,
      kind: record.kind,
      ticks: record.ticks,
      lag,
      anchor,
      candidates: [],
      candidateKind: 'none',
      issues: [],
      display: `${record.node}:${record.boot}:${record.kind}@${record.ticks}` +
        (record.source ? `[${record.source}]` : record.label ? `{${record.label}}` : ''),
    };
    evidence.push(event);
    if (!runs.has(runKey)) {
      runs.set(runKey, {
        key: runKey,
        node: record.node,
        boot: record.boot,
        drift: clock.drift,
        events: [],
      });
    }
    runs.get(runKey).events.push(event);
  }

  for (const [position, event] of evidence.entries()) {
    event.id = `${event.origin}[${event.index}]`;
    event.ordinal = position;
    // A content key that survives reordering and new events in later rounds.
    event.key = `${event.node}:${event.boot}:${event.kind}:${event.ticks}` +
      (event.record.source ? `@${event.record.source}` : '') +
      (event.record.label ? `#${event.record.label}` : '');
    assignCandidates(event, pulses);
  }

  return { clocks, pulses, pulseOrder, evidence, runs, recordsBytes };
}

/**
 * Candidate source pulses for a mark record:
 *  - explicit `source` (e.g. a synchronisation recorder clip) pins one pulse;
 *  - a bare `label` can match every pulse carrying that label — rebooted
 *    devices reuse labels, so this is a set, never a single pairing;
 *  - `drop`/`silent`/unlabelled records have no source at all.
 */
function assignCandidates(event, pulses) {
  const { record } = event;
  if (record.source !== undefined) {
    event.candidates = [{ pulse: pulses.get(record.source), provenance: 'explicit' }];
    event.candidateKind = 'pinned';
    if (record.label !== undefined && pulses.get(record.source).label !== record.label) {
      event.issues.push(
        `明示来源 ${record.source} 的标签是 ${pulses.get(record.source).label}，与记录的 ${record.label} 不一致`,
      );
    }
    return;
  }
  if (!record.label) return;
  const matches = [...pulses.values()].filter(pulse => pulse.label === record.label);
  if (matches.length === 0) {
    event.issues.push(`标签 ${record.label} 没有对应的源脉冲`);
    return;
  }
  event.candidates = matches.map(pulse => ({ pulse, provenance: 'label' }));
  event.candidateKind = matches.length === 1 ? 'unique' : 'ambiguous';
}

export function resolveQuestions(records, evidence) {
  if (records.questions === undefined) return [];
  if (!Array.isArray(records.questions)) fail('questions 需要数组');
  return records.questions.map((question, index) => {
    if (Array.isArray(question)) {
      if (question.length !== 2) fail(`questions[${index}] 需要两个事件引用`);
      return { id: null, refs: question, index };
    }
    if (isObject(question)) {
      if (!Array.isArray(question.refs) || question.refs.length !== 2) {
        fail(`questions[${index}].refs 需要两个事件引用`);
      }
      return {
        id: question.id === undefined ? null : String(question.id),
        refs: question.refs,
        index,
      };
    }
    fail(`questions[${index}] 需要数组或对象`);
  });
}

function matchSelector(event, selector) {
  if (typeof selector === 'string') {
    if (event.id === selector) return true;
    const parts = selector.split(':');
    if (parts.length < 3) return false;
    const kind = parts.at(-1);
    const boot = Number(parts.at(-2));
    const node = parts.slice(0, -2).join(':');
    if (!Number.isSafeInteger(boot)) return false;
    return event.node === node && event.boot === boot && event.kind === kind;
  }
  if (isObject(selector)) {
    if (selector.id !== undefined && event.id !== selector.id) return false;
    if (selector.origin !== undefined && event.origin !== selector.origin) return false;
    if (selector.index !== undefined && event.index !== selector.index) return false;
    if (selector.node !== undefined && event.node !== selector.node) return false;
    if (selector.boot !== undefined && event.boot !== selector.boot) return false;
    if (selector.kind !== undefined && event.kind !== selector.kind) return false;
    if (selector.ticks !== undefined && event.ticks !== selector.ticks) return false;
    if (selector.source !== undefined && event.record.source !== selector.source) return false;
    if (selector.label !== undefined && event.record.label !== selector.label) return false;
    return true;
  }
  fail('事件引用需要字符串或对象');
}

export function selectEvent(evidence, selector) {
  const matches = evidence.filter(event => matchSelector(event, selector));
  if (matches.length === 0) {
    throw new Error(`找不到事件 ${JSON.stringify(selector)}`);
  }
  if (matches.length > 1) {
    throw new Error(
      `事件 ${JSON.stringify(selector)} 不唯一，候选：` +
      matches.map(event => `${event.id}（${event.display}）`).join('、'),
    );
  }
  return matches[0];
}

export function questionKey(a, b) {
  const piece = event =>
    `${event.node}:${event.boot}:${event.kind}:${event.ticks}` +
    (event.record.source ? `@${event.record.source}` : '') +
    (event.record.label ? `#${event.record.label}` : '');
  return `${piece(a)}|${piece(b)}`;
}
