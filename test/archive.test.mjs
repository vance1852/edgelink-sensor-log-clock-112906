import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { normalizeRecords, selectEvent } from '../lib/records.mjs';
import { analyzeQuestion } from '../lib/analysis.mjs';
import { Archive, makeEntry, diffEntry, findPriorConclusions, archiveIndex, sha256 } from '../lib/archive.mjs';

const fixturePath = new URL('../fixtures/records.json', import.meta.url);

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'clock-archive-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('保存旧结论后能按事件内容键找回，而不是按数组位置', async () => {
  await withDir(async dir => {
    const raw = await readFile(fixturePath);
    const normalized = normalizeRecords(JSON.parse(raw), { recordsBytes: raw });
    const a = selectEvent(normalized.evidence, 'E:1:silent');
    const b = selectEvent(normalized.evidence, 'P:2:drop');
    const result = analyzeQuestion(normalized, a, b);

    const archive = new Archive(dir);
    await archive.save(makeEntry({
      id: 'round-1',
      result,
      normalized,
      inputs: { 'records.json': raw },
      aEvent: a,
      bEvent: b,
    }));

    const found = await findPriorConclusions(archive, a.key, b.key);
    assert.equal(found.length, 1);
    assert.equal(found[0].entry.format, 1);
    assert.equal(found[0].entry.question.a.key, a.key);
    assert.equal(found[0].entry.inputHashes['records.json'], sha256(raw));
  });
});

test('新证据改变先后时，对照指出具体改变的字段', async () => {
  await withDir(async dir => {
    const raw = await readFile(fixturePath);
    const parsed = JSON.parse(raw);
    const archive = new Archive(dir);

    const oldNorm = normalizeRecords(parsed, { recordsBytes: raw });
    const a = selectEvent(oldNorm.evidence, 'E:1:silent');
    const b = selectEvent(oldNorm.evidence, 'P:2:drop');
    const oldResult = analyzeQuestion(oldNorm, a, b);
    await archive.save(makeEntry({
      id: 'round-1', result: oldResult, normalized: oldNorm,
      inputs: { 'records.json': raw }, aEvent: a, bEvent: b,
    }));

    // Second round supplies the Q2 clips; the conclusion becomes proven-before.
    const newNorm = normalizeRecords(parsed, { includeLater: true, recordsBytes: raw });
    const a2 = selectEvent(newNorm.evidence, 'E:1:silent');
    const b2 = selectEvent(newNorm.evidence, 'P:2:drop');
    const newResult = analyzeQuestion(newNorm, a2, b2);

    const found = await findPriorConclusions(archive, a2.key, b2.key);
    assert.equal(found.length, 1);
    const diff = diffEntry(found[0].entry, newResult);
    assert.ok(diff.changed);
    assert.ok(diff.verdictChanged);
    assert.equal(newResult.verdict, 'before');
    assert.ok(diff.changes.some(change => change.field === 'status'));
  });
});

test('档案编号不允许路径穿越', async () => {
  await withDir(async dir => {
    const archive = new Archive(dir);
    await assert.rejects(archive.save({ id: '../escape' }), /只允许/);
  });
});

test('损坏的档案文件不会掩盖其余材料索引', async () => {
  await withDir(async dir => {
    const raw = await readFile(fixturePath);
    const normalized = normalizeRecords(JSON.parse(raw), { recordsBytes: raw });
    const a = selectEvent(normalized.evidence, 'E:1:silent');
    const b = selectEvent(normalized.evidence, 'P:2:drop');
    const result = analyzeQuestion(normalized, a, b);
    const archive = new Archive(dir);
    await archive.save(makeEntry({ id: 'good', result, normalized, aEvent: a, bEvent: b }));
    await writeFile(join(dir, 'broken.json'), '{ not json');
    const found = await findPriorConclusions(archive, a.key, b.key);
    assert.equal(found.length, 1);
    assert.equal(found[0].id, 'good');
  });
});

test('换了设备和试验事件，仍能按旧材料索引找回结论', async () => {
  await withDir(async dir => {
    const raw = await readFile(fixturePath);
    const normalized = normalizeRecords(JSON.parse(raw), { recordsBytes: raw });
    const a = selectEvent(normalized.evidence, 'E:1:silent');
    const b = selectEvent(normalized.evidence, 'P:2:drop');
    const result = analyzeQuestion(normalized, a, b);
    const archive = new Archive(dir);
    await archive.save(makeEntry({
      id: 'old-rig', result, normalized,
      inputs: { 'records.json': raw }, aEvent: a, bEvent: b,
    }));

    // A new round with entirely different devices does not know the old keys,
    // but can search the index by run or by a pulse it still cares about.
    const byRun = await archiveIndex(archive, { runKey: 'E:1' });
    assert.equal(byRun.length, 1);
    assert.equal(byRun[0].id, 'old-rig');
    assert.ok(byRun[0].links.some(link => link.runKey === 'E:1'));
    assert.ok(byRun[0].links.every(link => typeof link.eventDigest === 'string'));

    const byPulse = await archiveIndex(archive, { text: 'Q2' });
    assert.equal(byPulse.length, 0, 'Q2 was not used in the old conclusion');

    const unrelated = await archiveIndex(archive, { runKey: 'Z:9' });
    assert.equal(unrelated.length, 0);
  });
});
