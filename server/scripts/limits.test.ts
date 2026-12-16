import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { LimitsReader, codexLimits } from '../src/engines/codex/limits.js';
import { ClaudeLimits, USAGE_METHOD, fromEvent, fromUsage, type Probe } from '../src/engines/claude/limits.js';

const now = Date.now();
const resetsAt = Math.floor(now / 1000) + 3600;
const week = { windowDurationMins: 10080, usedPercent: 69, resetsAt };
const short = { windowDurationMins: 300, usedPercent: 3, resetsAt };

// --- Codex -----------------------------------------------------------------------

test('Codex: weekly and five-hour windows in either slot', () => {
  const weekOnly = { usedPercent: 69, resetsAt };
  assert.deepEqual(codexLimits({ rateLimits: { primary: week } }, now), { at: now, week: weekOnly });
  assert.deepEqual(codexLimits({ rateLimitsByLimitId: { codex: { primary: short, secondary: week } } }, now),
    { at: now, fiveHour: { usedPercent: 3, resetsAt }, week: weekOnly });
  assert.equal(codexLimits({ rateLimits: { primary: { ...short, windowDurationMins: 60 } } }, now), null);
  assert.equal(codexLimits({ rateLimitsByLimitId: { other: { primary: week } } }, now), null);
  assert.equal(codexLimits({ rateLimits: { limitId: 'other', primary: week },
    rateLimitsByLimitId: { other: { primary: week } } }, now), null);
  assert.equal(codexLimits({ rateLimits: { primary: week } }, resetsAt * 1000), null);
  for (const usedPercent of [-1, NaN, Infinity]) {
    assert.equal(codexLimits({ rateLimits: { primary: { ...week, usedPercent } } }, now), null);
  }
  // Перерасход показываем как 100%.
  for (const [usedPercent, shown] of [[0, 0], [100, 100], [101, 100]]) {
    assert.equal(codexLimits({ rateLimits: { primary: { ...week, usedPercent } } }, now)?.week?.usedPercent, shown);
  }
});

test('Codex: one CLI request serves concurrent chats without starting a thread', async () => {
  const reader = new LimitsReader();
  let starts = 0;
  const run = () => {
    starts++;
    return spawn(process.execPath, ['-e', `
      require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
        const {id,method}=JSON.parse(line);
        if (method==='initialized')return;
        if (!['initialize','account/rateLimits/read'].includes(method))process.exit(2);
        const result=method==='initialize'?{}:{rateLimits:{primary:${JSON.stringify(week)}}};
        console.log(JSON.stringify({id,result}));
      });
    `], { windowsHide: true });
  };
  const read = () => reader.read(run, process.cwd());
  const [a, b] = await Promise.all([read(), read()]);
  assert.deepEqual(a?.week, { usedPercent: 69, resetsAt });
  assert.deepEqual(b, a);
  assert.deepEqual(await read(), a);
  assert.equal(starts, 1);
});

// --- Claude ----------------------------------------------------------------------

const iso = (s: number) => new Date(s * 1000).toISOString();
const weekReset = Math.floor(now / 1000) + 3 * 86400;
// Форма как у настоящего ответа SDK 0.3.346, с лишними полями.
const usage = {
  subscription_type: 'max',
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 6, utilization_precise: 5.9, resets_at: iso(resetsAt), limit_dollars: null },
    seven_day: { utilization: 13, utilization_precise: 12.7, resets_at: iso(weekReset) },
    seven_day_opus: null,
    limits: [{ kind: 'session', percent: 6 }],
  },
};
const event = {
  status: 'allowed', resetsAt, rateLimitType: 'five_hour',
  unifiedWindows: {
    five_hour: { utilization: 0.06, resetsAt, status: 'allowed' },
    seven_day: { utilization: 0.13, resetsAt: weekReset, status: 'allowed' },
  },
};

test('Claude: parses the usage method and the turn event', () => {
  assert.deepEqual(fromUsage(usage, now), {
    at: now, fiveHour: { usedPercent: 5.9, resetsAt }, week: { usedPercent: 12.7, resetsAt: weekReset },
  });
  assert.deepEqual(fromEvent(event, now), {
    at: now, fiveHour: { usedPercent: 6, resetsAt }, week: { usedPercent: 13, resetsAt: weekReset },
  });
});

test('Claude: unknown shapes give no data instead of an error', () => {
  for (const data of [undefined, null, 42, 'x', [], {}, { rate_limits: null }, { rate_limits: 'x' },
    { rate_limits: { five_hour: { utilization: '6', resets_at: iso(resetsAt) } } },
    { rate_limits: { five_hour: { utilization: 6, resets_at: 'soon' } } },
    { rate_limits: { five_hour: { utilization: 6, resets_at: iso(resetsAt + 30 * 86400) } } },
    { rate_limits: { seven_day: { utilization: null, utilization_precise: null, resets_at: iso(weekReset) } } },
  ]) {
    assert.equal(fromUsage(data, now), null, JSON.stringify(data));
  }
  for (const info of [undefined, null, {}, { unifiedWindows: [] }, { unifiedWindows: { five_hour: 1 } },
    { unifiedWindows: { five_hour: { utilization: 0.1, resetsAt: 'x' } } },
    { unifiedWindows: { seven_day: { utilization: 0.1, resetsAt: Math.floor(now / 1000) - 5 } } },
  ]) {
    assert.equal(fromEvent(info, now), null, JSON.stringify(info));
  }
});

/** Поддельный Query: только нужный метод (или его отсутствие). */
function fakeQuery(method?: (...args: unknown[]) => unknown): Query {
  return (method ? { [USAGE_METHOD]: method } : {}) as unknown as Query;
}
function countingProbe(q: Query): Probe & { calls: number } {
  const probe = (async (fn: (q: Query) => Promise<unknown>) => {
    probe.calls++;
    return fn(q);
  }) as Probe & { calls: number };
  probe.calls = 0;
  return probe;
}

test('Claude: reads through a probe, caches, and coalesces concurrent reads', async () => {
  let calls = 0;
  const limits = new ClaudeLimits();
  const probe = countingProbe(fakeQuery(async () => (calls++, usage)));
  const [a, b] = await Promise.all([limits.read(undefined, probe), limits.read(undefined, probe)]);
  assert.equal(a?.fiveHour?.usedPercent, 5.9);
  assert.deepEqual(b, a);
  assert.deepEqual(await limits.read(undefined, probe), a);
  assert.equal(calls, 1);
  assert.equal(probe.calls, 1);
});

test('Claude: a live session is used instead of starting a process', async () => {
  const limits = new ClaudeLimits();
  const probe = countingProbe(fakeQuery());
  const value = await limits.read(fakeQuery(async () => usage), probe);
  assert.equal(value?.week?.usedPercent, 12.7);
  assert.equal(probe.calls, 0);
});

test('Claude: a missing method is not retried, turn events still work', async () => {
  const limits = new ClaudeLimits();
  const probe = countingProbe(fakeQuery());
  assert.equal(await limits.read(undefined, probe), null);
  assert.equal(await limits.read(undefined, probe), null);
  assert.equal(probe.calls, 1);
  limits.record(event);
  limits.record({ unifiedWindows: 'changed' });
  assert.equal((await limits.read(undefined, probe))?.week?.usedPercent, 13);
  assert.equal(probe.calls, 1);
});

test('Claude: errors, hangs and failed launches give null without throwing', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    assert.equal(await new ClaudeLimits().read(fakeQuery(() => { throw new Error('sync'); }), countingProbe(fakeQuery())), null);
    assert.equal(await new ClaudeLimits().read(fakeQuery(async () => { throw new Error('async'); }), countingProbe(fakeQuery())), null);
    assert.equal(await new ClaudeLimits().read(undefined, (async () => { throw new Error('spawn failed'); }) as Probe), null);
    // Метод не отвечает: тайм-аут, а поздний отказ после него не становится необработанным.
    let late: (e: Error) => void = () => {};
    const hang = new ClaudeLimits(50);
    assert.equal(await hang.read(fakeQuery(() => new Promise((_, reject) => { late = reject; })), countingProbe(fakeQuery())), null);
    late(new Error('closed'));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('Claude: a failed read keeps the last known windows', async () => {
  const limits = new ClaudeLimits();
  limits.record(event);
  const value = await limits.read(fakeQuery(async () => { throw new Error('gone'); }), countingProbe(fakeQuery()));
  assert.equal(value?.fiveHour?.usedPercent, 6);
});
