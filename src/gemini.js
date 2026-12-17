// Every physical request to Gemini goes through the gate below, including the
// ones Omega's provider resends by itself, so pacing and the daily budget hold.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { createProviderFromModel } from '@future-agi/omega-core';

const MARGIN_MS = 250;
const MAX_WAIT_MS = 120_000;

export class DailyQuotaError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DailyQuotaError';
  }
}

/** Gemini's daily quotas reset at midnight Pacific time. */
export function quotaDay(date) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(date);
}

function waitFor(response, body, attempt) {
  const hinted = Number(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(body)?.[1] ?? response.headers.get('retry-after'));
  const ms = hinted > 0 ? hinted * 1000 + 1000 : 15_000 * 2 ** attempt;
  return Math.min(ms, MAX_WAIT_MS);
}

export function createGeminiGate({ usageFile, rpm, rpd, maxRetries, fetchImpl = fetch, sleep = delay, now = () => new Date(), onEvent = () => {} }) {
  const interval = Math.ceil(60_000 / rpm) + MARGIN_MS;
  let queue = Promise.resolve();

  function usage() {
    const day = quotaDay(now());
    const saved = existsSync(usageFile) ? JSON.parse(readFileSync(usageFile, 'utf8')) : {};
    if (saved.day === day) return saved;
    return { day, count: 0, exhausted: false, lastAt: saved.lastAt ?? 0 };
  }

  function save(value) {
    writeFileSync(`${usageFile}.tmp`, JSON.stringify(value));
    renameSync(`${usageFile}.tmp`, usageFile);
  }

  function stop(reason) {
    save({ ...usage(), exhausted: true });
    onEvent('quota_stop', reason);
    return new DailyQuotaError(reason);
  }

  // Waits for a free slot and counts the request before it is sent.
  async function takeSlot() {
    const before = usage();
    if (before.exhausted) throw new DailyQuotaError('Gemini daily quota is used up');
    if (before.count >= rpd) throw stop(`Daily budget of ${rpd} Gemini requests is used up`);
    const wait = before.lastAt + interval - now().getTime();
    if (wait > 0) await sleep(wait);
    const current = usage();
    save({ ...current, count: current.count + 1, lastAt: now().getTime() });
  }

  function reserve() {
    const turn = queue.then(takeSlot);
    queue = turn.catch(() => {}); // the caller of this turn receives the error
    return turn;
  }

  return {
    usage,
    get exhausted() {
      return usage().exhausted;
    },
    async fetch(url, options) {
      for (let attempt = 0; ; attempt += 1) {
        await reserve();
        const response = await fetchImpl(url, options);
        if (response.status !== 429) return response;
        const body = await response.clone().text();
        if (/per[ _]?day|daily/i.test(body)) throw stop('Gemini reported that the daily quota is used up');
        if (attempt >= maxRetries) return response;
        const ms = waitFor(response, body, attempt);
        onEvent('rate_limited', `Gemini is rate limiting; waiting ${Math.round(ms / 1000)}s`);
        await sleep(ms);
      }
    }
  };
}

export function createGeminiProvider({ model, apiKey, gate }) {
  // An empty env stops Omega from picking up keys or gateways we did not choose.
  return createProviderFromModel(`google:${model}`, { apiKey, env: {}, fetch: gate.fetch });
}
