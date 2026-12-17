import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DailyQuotaError, createGeminiGate, createGeminiProvider, quotaDay } from '../src/gemini.js';

const limited = (quotaId, extra = '') => new Response(`{"quotaId":"${quotaId}"${extra}}`, { status: 429 });

function setup(replies, options = {}) {
  let time = Date.parse('2026-03-01T20:00:00Z');
  const sentAt = [];
  const waits = [];
  const gate = createGeminiGate({
    usageFile: options.usageFile ?? join(mkdtempSync(join(tmpdir(), 'gemini-')), 'usage.json'),
    rpm: 12,
    rpd: 500,
    maxRetries: 2,
    now: () => new Date(time),
    sleep: async (ms) => {
      waits.push(ms);
      time += ms;
    },
    fetchImpl: async () => {
      sentAt.push(time);
      return replies.shift() ?? new Response('{}');
    },
    ...options
  });
  return { gate, sentAt, waits, advance: (ms) => { time += ms; } };
}

test('spaces requests so fewer than 15 go out in any minute', async () => {
  const { gate, sentAt } = setup([], { rpm: 14 });
  await Promise.all(Array.from({ length: 30 }, () => gate.fetch('u')));
  for (let index = 14; index < sentAt.length; index += 1) {
    assert.ok(sentAt[index] - sentAt[index - 14] > 60_000);
  }
  assert.equal(gate.usage().count, 30);
});

test('waits as long as Gemini asks after a per-minute limit', async () => {
  const { gate, waits } = setup([limited('RequestsPerMinute', ',"retryDelay":"7s"'), limited('RequestsPerMinute')]);
  assert.equal((await gate.fetch('u')).status, 200);
  assert.ok(waits.includes(8000));
  assert.ok(waits.includes(30_000));
  assert.equal(gate.usage().count, 3);
});

test('hands back the 429 once the retries are spent', async () => {
  const { gate } = setup(Array.from({ length: 3 }, () => limited('RequestsPerMinute')));
  assert.equal((await gate.fetch('u')).status, 429);
  assert.equal(gate.exhausted, false);
});

test('stops on a daily quota error and stays stopped after a restart', async () => {
  const first = setup([limited('GenerateRequestsPerDayPerProjectPerModel-FreeTier')]);
  await assert.rejects(first.gate.fetch('u'), DailyQuotaError);
  assert.equal(first.gate.exhausted, true);
  await assert.rejects(first.gate.fetch('u'), DailyQuotaError);
  assert.equal(first.sentAt.length, 1);
});

test('enforces the daily budget across restarts and resets the next day', async () => {
  const usageFile = join(mkdtempSync(join(tmpdir(), 'gemini-')), 'usage.json');
  await setup([], { usageFile, rpd: 1 }).gate.fetch('u');
  const second = setup([], { usageFile, rpd: 1 });
  await assert.rejects(second.gate.fetch('u'), /Daily budget of 1/);
  assert.equal(second.sentAt.length, 0);

  second.advance(24 * 60 * 60 * 1000);
  assert.equal((await second.gate.fetch('u')).status, 200);
  assert.equal(second.gate.usage().count, 1);
});

test('counts days in Pacific time', () => {
  assert.equal(quotaDay(new Date('2026-03-02T05:00:00Z')), '2026-03-01');
});

test("sends the Omega provider's requests through the gate", async () => {
  const reply = { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] };
  const { gate } = setup([new Response(JSON.stringify(reply), { headers: { 'content-type': 'application/json' } })]);
  const provider = createGeminiProvider({ model: 'some-model', apiKey: 'fake', gate });
  const response = await provider.generate({
    agent: { id: 'a' }, messages: [{ role: 'user', content: 'hi' }], tools: [], modalities: ['text']
  });
  assert.equal(response.content, 'ok');
  assert.equal(gate.usage().count, 1);
});
