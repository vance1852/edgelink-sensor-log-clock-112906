import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("两次脉冲标签相同，盒子重启前后也认出同名标记。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.equal(records.pulses[0].label,records.pulses[1].label);
  assert.equal(records.events[0].label,records.events[3].label);
  assert.notEqual(records.events[0].boot,records.events[3].boot);
});
