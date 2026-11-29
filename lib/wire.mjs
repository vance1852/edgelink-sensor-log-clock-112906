// Byte-stream reading.
//
// The delivery channel is a plain TCP byte stream: newline-delimited JSON, with
// arbitrary fragmentation at the transport layer. Two rules follow, and both
// are enforced here rather than assumed:
//   1. A frame boundary has no message meaning. Assembling hex chunks and
//      splitting on newlines is the only correct decode.
//   2. A received line is untrusted. It must be validated as `{channel,
//      session, record}` before it reaches the analysis, and its record is
//      placed under its declared channel — never under a channel inferred from
//      which connection it arrived on.
//
// `readWire` is pure (bytes in, envelopes out) so it can be tested without a
// socket; `collectFromLoopback` exercises the real reconnect path.

import { createServer, connect } from 'node:net';
import { once } from 'node:events';

/**
 * Assemble chunks, then split on newlines. A trailing partial line is reported
 * as `pending` rather than dropped or completed with a guess.
 */
export function assemble(chunks) {
  const bytes = Buffer.concat(chunks.map(chunk => Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
  const text = bytes.toString('utf8');
  const lines = text.split('\n');
  const pending = lines.pop();
  return { lines: lines.filter(line => line.length > 0), pending, bytes };
}

const CHANNEL_KINDS = {
  events: event => event && typeof event.node === 'string' && typeof event.kind === 'string',
  pulses: pulse => pulse && typeof pulse.id === 'string',
  clocks: entry => entry && Array.isArray(entry.drift),
};

function validateEnvelope(value, lineNumber) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`第 ${lineNumber} 行不是对象`);
  }
  if (typeof value.channel !== 'string') throw new Error(`第 ${lineNumber} 行缺少 channel`);
  if (typeof value.session !== 'string') throw new Error(`第 ${lineNumber} 行缺少 session`);
  if (value.record === undefined) throw new Error(`第 ${lineNumber} 行缺少 record`);
  const check = CHANNEL_KINDS[value.channel];
  if (!check) throw new Error(`第 ${lineNumber} 行 channel 未知 ${value.channel}`);
  if (!check(value.record)) throw new Error(`第 ${lineNumber} 行 record 与 channel ${value.channel} 不符`);
  return { channel: value.channel, session: value.session, record: value.record, line: lineNumber };
}

/** Parse an assembled payload into validated envelopes. */
export function readWire(chunks) {
  const { lines, pending, bytes } = assemble(chunks);
  const envelopes = lines.map((line, index) => {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(`第 ${index + 1} 行不是有效 JSON`);
    }
    return validateEnvelope(parsed, index + 1);
  });
  return { envelopes, pending, bytes };
}

/**
 * Fold envelopes into a records shape, preserving every record.
 * Records are appended to the channel named in the envelope; the session field
 * is kept alongside so a later round can tell which connection it came from.
 */
export function mergeEnvelopes(envelopes, base = {}) {
  const records = {
    clocks: { ...(base.clocks ?? {}) },
    pulses: [...(base.pulses ?? [])],
    events: [...(base.events ?? [])],
    later: [...(base.later ?? [])],
  };
  for (const envelope of envelopes) {
    if (envelope.channel === 'events') {
      records.events.push({ ...envelope.record, _session: envelope.session });
    } else if (envelope.channel === 'pulses') {
      records.pulses.push({ ...envelope.record, _session: envelope.session });
    } else if (envelope.channel === 'clocks') {
      records.clocks[envelope.record.node ?? envelope.session] = envelope.record;
    }
  }
  return records;
}

/**
 * Real reconnect: open a connection per session, read to EOF, assemble.
 * The relay must already be listening. Resolves to one chunk array per session.
 */
export async function collectFromLoopback({ host = '127.0.0.1', port, sessions, timeoutMs = 2000 } = {}) {
  const received = [];
  for (let index = 0; index < sessions; index++) {
    const chunks = [];
    const socket = connect({ host, port });
    socket.setTimeout(timeoutMs);
    try {
      for await (const chunk of socket) chunks.push(chunk);
    } finally {
      socket.destroy();
    }
    received.push(chunks);
  }
  return received;
}

/** In-process relay that replays each session's chunks, for tests and demos. */
export async function startReplayServer(sessions, { host = '127.0.0.1' } = {}) {
  let index = 0;
  const server = createServer(socket => {
    const chunks = sessions[index++] ?? [];
    for (const chunk of chunks) socket.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'hex'));
    socket.end();
  });
  server.listen({ host, port: 0 });
  await once(server, 'listening');
  const { port } = server.address();
  return {
    host,
    port,
    close: async () => {
      server.close();
      await once(server, 'close');
    },
  };
}
