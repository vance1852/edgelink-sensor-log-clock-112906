// Read a material folder.
//
// The canonical layout is fixtures/{manifest.json, program.txt, records.json},
// where manifest.json carries SHA-256 of the two raw files. A folder without a
// manifest is still readable (a field round may hand over loose files); the
// hashes are then reported as "not declared" rather than fabricated.
//
// Nothing here interprets the records. Interpretation lives in records.mjs and
// model.mjs, so a malformed clock or a conflicting sync mark is a validation
// error with a path, never a silent guess.

import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function readInput(folder = 'fixtures') {
  let manifest = null;
  try {
    manifest = JSON.parse(await readFile(join(folder, 'manifest.json'), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const files = {};
  for (const name of ['program.txt', 'records.json']) {
    const bytes = await readFile(join(folder, name));
    if (manifest && manifest[name] !== undefined &&
      createHash('sha256').update(bytes).digest('hex') !== manifest[name]) {
      throw new Error('资料原始字节与清单不符 ' + name);
    }
    files[name] = bytes;
  }

  const records = JSON.parse(files['records.json'].toString('utf8'));
  return {
    source: files['program.txt'],
    records,
    recordsBytes: files['records.json'],
    programBytes: files['program.txt'],
    manifest,
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const input = await readInput(process.argv[2]);
  console.log(JSON.stringify({
    bytes: input.source.length,
    fields: Object.keys(input.records).sort(),
    manifest: input.manifest === null ? '未声明' : '已核对',
  }));
}
