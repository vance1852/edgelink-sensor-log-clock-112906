// Evidence archive.
//
// A later round must answer "which material backed the old conclusion, and what
// did the new evidence change?" without trusting a hand-copied summary. Each
// saved conclusion stores:
//   - the SHA-256 of every input file and of each record and pulse that mattered;
//   - the hypothesis links by content key, not array position;
//   - the exact rational gap bounds and the verdict.
// Re-analysis matches on the content key, so adding events or reordering the
// record file in a new round does not silently retarget an old conclusion.

import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Frac } from './lp.mjs';

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function fracRecord(value) {
  return value === null || value === undefined
    ? null
    : { n: value.n.toString(), d: value.d.toString() };
}

function fracFrom(record) {
  return record === null ? null : new Frac(BigInt(record.n), BigInt(record.d));
}

function linkKey(link) {
  return `${link.event.runKey}|${link.pulse.id}|${link.event.kind}|${link.event.ticks}`;
}

function serialiseEvent(event) {
  return {
    key: event.key,
    runKey: event.runKey,
    digest: event.digest,
    ticks: event.ticks,
    kind: event.kind,
    source: event.record.source ?? null,
    label: event.record.label ?? null,
  };
}

/**
 * Build a serialisable conclusion entry for one analysed question.
 * `inputs` maps file name -> raw bytes; `normalized.recordsBytes` is the raw
 * records file used for this analysis (may differ in later rounds).
 */
export function makeEntry({
  id,
  result,
  normalized,
  inputs = {},
  aEvent = null,
  bEvent = null,
  createdAt = null,
  note = null,
}) {
  const links = [];
  const seen = new Set();
  for (const hypothesis of result.hypotheses ?? []) {
    for (const link of hypothesis.links ?? []) {
      if (!link.pulse || !link.event) continue;
      const key = linkKey(link);
      if (seen.has(key)) continue;
      seen.add(key);
      links.push({
        runKey: link.event.runKey,
        pulse: link.pulse.id,
        pulseLabel: link.pulse.label,
        event: serialiseEvent(link.event),
        provenance: link.provenance ?? (link.synthetic ? 'clip' : 'label'),
      });
    }
  }
  links.sort((left, right) => linkKeyOf(left).localeCompare(linkKeyOf(right)));

  return {
    format: 1,
    id,
    question: {
      a: aEvent ? serialiseEvent(aEvent) : { key: result.a.key, display: result.a.display },
      b: bEvent ? serialiseEvent(bEvent) : { key: result.b.key, display: result.b.display },
    },
    status: result.status,
    verdict: result.verdict,
    gap: result.gap ? { lo: fracRecord(result.gap.lo), hi: fracRecord(result.gap.hi) } : null,
    marginalGap: result.marginalGap
      ? { lo: fracRecord(result.marginalGap.lo), hi: fracRecord(result.marginalGap.hi) }
      : null,
    jointHelped: !!result.jointHelped,
    hypothesesTotal: result.totalHypotheses,
    feasible: result.feasibleCount,
    links,
    inputHashes: Object.fromEntries(
      Object.entries(inputs).map(([name, bytes]) => [name, sha256(bytes)]),
    ),
    recordsDigest: normalized?.recordsBytes ? sha256(normalized.recordsBytes) : null,
    createdAt,
    note,
  };
}

function linkKeyOf(link) {
  return `${link.runKey}|${link.pulse}|${link.event.kind}|${link.event.ticks}`;
}

export class Archive {
  constructor(folder) {
    this.folder = resolve(folder);
  }

  path(id) {
    if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new Error('档案编号只允许字母数字与 ._-');
    return join(this.folder, `${id}.json`);
  }

  async save(entry) {
    await mkdir(this.folder, { recursive: true });
    const payload = { ...JSON.parse(JSON.stringify(entry)), archivedAt: new Date().toISOString() };
    const target = this.path(entry.id);
    await writeFile(target, JSON.stringify(payload, null, 2) + '\n');
    return target;
  }

  async load(id) {
    return JSON.parse(await readFile(this.path(id), 'utf8'));
  }

  async list() {
    try {
      const names = await readdir(this.folder);
      return names.filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)).sort();
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }
}

/** Compare a stored entry with a fresh result on the same question. */
export function diffEntry(entry, fresh) {
  const changes = [];
  if (entry.verdict !== fresh.verdict) {
    changes.push({ field: 'verdict', from: entry.verdict, to: fresh.verdict });
  }
  if (entry.status !== fresh.status) {
    changes.push({ field: 'status', from: entry.status, to: fresh.status });
  }
  const oldGap = entry.gap ? { lo: fracFrom(entry.gap.lo), hi: fracFrom(entry.gap.hi) } : null;
  if (oldGap && fresh.gap) {
    if (!oldGap.lo.eq(fresh.gap.lo)) {
      changes.push({ field: 'gap.lo', from: oldGap.lo.toString(), to: fresh.gap.lo.toString() });
    }
    if (!oldGap.hi.eq(fresh.gap.hi)) {
      changes.push({ field: 'gap.hi', from: oldGap.hi.toString(), to: fresh.gap.hi.toString() });
    }
  } else if (!!oldGap !== !!fresh.gap) {
    changes.push({ field: 'gap', from: oldGap ? '有界' : '无界', to: fresh.gap ? '有界' : '无界' });
  }
  if (entry.hypothesesTotal !== fresh.totalHypotheses) {
    changes.push({ field: 'hypotheses', from: entry.hypothesesTotal, to: fresh.totalHypotheses });
  }
  return {
    changed: changes.length > 0,
    verdictChanged: entry.verdict !== fresh.verdict,
    changes,
  };
}

function entryKey(entry, side) {
  return entry.question?.[side]?.key ?? entry[side]?.key ?? entry[side]?.id ?? null;
}

/** All archived conclusions about the same pair of events, in either order. */
export async function findPriorConclusions(archive, aKey, bKey) {
  const matches = [];
  for (const id of await archive.list()) {
    try {
      const entry = await archive.load(id);
      const left = entryKey(entry, 'a');
      const right = entryKey(entry, 'b');
      if ((left === aKey && right === bKey) || (left === bKey && right === aKey)) {
        matches.push({ id, entry });
      }
    } catch {
      // A malformed archive file must not hide the rest of the material index.
    }
  }
  return matches;
}

/**
 * Material index of everything archived, independent of the current devices and
 * questions. A later round that changed the rig entirely can still find which
 * records, pulses and input files backed an old conclusion.
 */
export async function archiveIndex(archive, { runKey = null, text = null } = {}) {
  const index = [];
  for (const id of await archive.list()) {
    try {
      const entry = await archive.load(id);
      const haystack = [
        entry.question?.a?.key,
        entry.question?.b?.key,
        entry.question?.a?.display,
        entry.question?.b?.display,
        entry.note,
        ...entry.links.map(link => `${link.runKey} ${link.pulse} ${link.event.key}`),
      ].filter(Boolean).join(' ');
      if (runKey && !haystack.includes(runKey)) continue;
      if (text && !haystack.includes(text)) continue;
      index.push({
        id,
        archivedAt: entry.archivedAt ?? null,
        question: {
          a: entry.question?.a?.key ?? null,
          b: entry.question?.b?.key ?? null,
        },
        verdict: entry.verdict,
        status: entry.status,
        gap: entry.gap ? `${entry.gap.lo.n}/${entry.gap.lo.d}..${entry.gap.hi.n}/${entry.gap.hi.d}` : null,
        links: entry.links.map(link => ({
          runKey: link.runKey,
          pulse: link.pulse,
          event: link.event.key,
          eventDigest: link.event.digest,
        })),
        inputHashes: entry.inputHashes,
        note: entry.note ?? null,
      });
    } catch {
      // Skip malformed files rather than failing the whole index.
    }
  }
  return index;
}
