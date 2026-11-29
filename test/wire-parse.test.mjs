import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { readWire, assemble, mergeEnvelopes, collectFromLoopback, startReplayServer } from '../lib/wire.mjs';

const wire = JSON.parse(await readFile(new URL('../fixtures/wire.json', import.meta.url), 'utf8'));
// wire.json stores transport frames as hex; decode each connection's chunks.
const sessions = wire.map(chunks => chunks.map(chunk => Buffer.from(chunk, 'hex')));

test('分片边界没有消息含义：拼接后按换行切分', () => {
  // Two connections; the README says their hex content is concatenated, which
  // is safe because each connection ends on a message boundary.
  const { envelopes, pending } = readWire(sessions.flat());
  assert.equal(pending, '');
  assert.equal(envelopes.length, 5);
  assert.deepEqual(envelopes.map(envelope => envelope.channel), ['events', 'events', 'events', 'events', 'events']);
});

test('逐字节投递与整块投递得到相同的报文', () => {
  const whole = Buffer.concat(sessions.map(chunks => Buffer.concat(chunks)));
  const bytes = [...whole].map(byte => Buffer.from([byte]));
  const a = readWire([whole]);
  const b = readWire(bytes);
  assert.deepEqual(a.envelopes, b.envelopes);
});

test('未结束的尾行被报告为 pending，而不是猜成完整报文', () => {
  const complete = Buffer.from('{"channel":"events","session":"E","record":{"node":"E","boot":1,"kind":"drop","ticks":1}}\n');
  const partial = Buffer.from('{"channel":"events","session":"E","record":{"node":"E"');
  const { envelopes, pending } = readWire([complete, partial]);
  assert.equal(envelopes.length, 1);
  assert.ok(pending.includes('"node":"E"'));
});

test('未知 channel 或与 channel 不符的 record 会被拒绝', () => {
  assert.throws(
    () => readWire([Buffer.from('{"channel":"mystery","session":"E","record":{}}\n')]),
    /channel 未知/,
  );
  assert.throws(
    () => readWire([Buffer.from('{"channel":"pulses","session":"E","record":{"node":"E","kind":"drop"}}\n')]),
    /与 channel/,
  );
});

test('报文按声明的 channel 归档，不被连接顺序误导', async () => {
  const base = JSON.parse(await readFile(new URL('../fixtures/records.json', import.meta.url), 'utf8'));
  const { envelopes } = readWire(sessions.flat());
  const merged = mergeEnvelopes(envelopes, base);
  // Five event envelopes arrive, all under `events`, regardless of the wire's
  // two connections and their chunk boundaries.
  assert.equal(merged.events.length, base.events.length + 5);
  for (const event of merged.events.slice(base.events.length)) {
    assert.ok(event._session === 'E' || event._session === 'P');
  }
});

test('回环重连能原样取得两个合成报文流', async () => {
  const hexSessions = wire; // startReplayServer takes hex chunks
  const server = await startReplayServer(hexSessions);
  try {
    const observed = await collectFromLoopback({ port: server.port, sessions: hexSessions.length });
    assert.equal(observed.length, 2);
    for (const [index, chunks] of observed.entries()) {
      assert.equal(Buffer.concat(chunks).toString('hex'), hexSessions[index].join(''));
    }
  } finally {
    await server.close();
  }
});
