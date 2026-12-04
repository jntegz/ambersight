// Durable Object duration and rows: read with the other usage, counted against the free daily
// limits and in the estimated bill, and tolerated when an account does not return them.
// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_THRESHOLDS, defaultConfig } from '../src/shared/config';
import { quotaFindings, type CheckInput } from '../src/worker/checks';
import { buildAnalytics } from '../src/worker/analytics';
import { monthlyCost } from '../src/worker/cost';
import { getAccountState, setAccountState, setSettings, upsertAccount } from '../src/worker/db';
import { digestData, renderDigest } from '../src/worker/digest';
import type { Env } from '../src/worker/env';
import { buildOverview } from '../src/worker/overview';
import { runScan } from '../src/worker/scan';
import { createD1 } from './d1';
import { fakeFetch, NOW, type FakeOptions } from './fixtures';

afterEach(() => vi.unstubAllGlobals());

const HOUR = 3_600_000;
const DO_BINDING = JSON.stringify([{ type: 'durable_object_namespace', name: 'ROOM', target: 'Room' }]);

/** An account that has tracked usage since `first`, with one Worker that binds a Durable Object. */
async function setup(opts: FakeOptions, first = '2026-10-01T00:00:00Z', plan: 'free' | 'paid' = 'paid') {
  vi.stubGlobal('fetch', fakeFetch(opts).fn);
  const e: Env = { DB: createD1(), ASSETS: {} as Fetcher, CF_API_TOKEN: 't', ADMIN_PASSPHRASE: 'correct horse battery' };
  await upsertAccount(e.DB, { id: 'acc1' }, NOW).run();
  await setSettings(e.DB, { config: JSON.stringify({ ...defaultConfig(), plan }) }).run();
  await setAccountState(e.DB, 'acc1', { first_metrics_at: first, rollup_day: '2026-11-08' }).run();
  await e.DB.prepare(`INSERT INTO workers (account, name, bindings, last_seen) VALUES ('acc1', 'api', ?1, ?2)`).bind(DO_BINDING, NOW.toISOString()).run();
  const sum = async (metric: string, table = 'quota_hourly') =>
    (await e.DB.prepare(`SELECT SUM(value) AS v FROM ${table} WHERE account = 'acc1' AND metric = ?1`).bind(metric).first<number>('v')) ?? 0;
  const scan = (now = NOW) => runScan(e, now, { account: 'acc1' });
  return { e, scan, sum };
}

const usage = [
  { datetimeHour: '2026-11-02T03:00:00Z', duration: 1000, rowsRead: 50, rowsWritten: 5 },
  { datetimeHour: '2026-11-06T03:00:00Z', duration: 2000, rowsRead: 60, rowsWritten: 6 },
  { datetimeHour: '2026-11-09T10:00:00Z', duration: 4000, rowsRead: 70, rowsWritten: 7 },
];

describe('Durable Object usage in a scan', () => {
  it('reads from the start of the month the first time, then only what is new', async () => {
    const s = await setup({ doUsage: { rows: usage } });
    await s.scan();
    expect(await s.sum('do.duration')).toBe(7000);
    expect(await s.sum('do.rowsRead')).toBe(180);
    expect(await s.sum('do.rowsWritten')).toBe(18);
    // Days that were rolled up before have it too, so Analytics and the overview agree.
    expect(await s.sum('do.duration', 'quota_daily')).toBe(3000);
    expect((await getAccountState(s.e.DB, 'acc1')).do_usage_next).toBe('2026-11-09T12:00:00.000Z');
    // Old hours are not read again: a change there is not seen.
    vi.stubGlobal('fetch', fakeFetch({ doUsage: { rows: [{ ...usage[0], duration: 99_999 }, ...usage.slice(1)] } }).fn);
    await s.e.DB.prepare('UPDATE workers SET bindings = ?1').bind(DO_BINDING).run();
    await s.scan(new Date(NOW.getTime() + HOUR));
    expect(await s.sum('do.duration')).toBe(7000);
  });

  it('goes back as far as the other usage and no further, which would skew the forecast', async () => {
    const s = await setup({ doUsage: { rows: usage } }, '2026-11-05T08:00:00Z');
    await s.scan();
    expect(await s.sum('do.duration')).toBe(6000);
    // The first scan of an account stores the 48 hours before it, so these count from there too.
    const fresh = await setup({ doUsage: { rows: usage } }, '2026-11-08T02:00:00Z');
    await fresh.scan();
    expect(await fresh.sum('do.duration')).toBe(6000);
  });

  it('fills the gap that an outage leaves, instead of waiting a day and skipping it', async () => {
    const later = (h: number) => new Date(NOW.getTime() + h * HOUR);
    const during = [13, 14, 15].map((h) => ({ datetimeHour: `2026-11-09T${h}:00:00Z`, duration: 500, rowsRead: 5, rowsWritten: 1 }));
    const opts: FakeOptions = { doUsage: { rows: [...usage, ...during] } };
    const s = await setup(opts);
    const scan = async (h: number) => {
      await s.e.DB.prepare('UPDATE workers SET bindings = ?1').bind(DO_BINDING).run();
      await s.scan(later(h));
    };
    await scan(0);
    expect(await s.sum('do.duration')).toBe(7000);
    opts.doUsage!.down = 502;
    for (const h of [1, 2, 3]) await scan(h);
    expect(await s.sum('do.duration')).toBe(7000);
    expect((await buildOverview(s.e, 'acc1', later(3))).cost?.doDurationMissing).toBe(true);
    // An outage is not a refusal: the very next scan asks again, for all of it.
    opts.doUsage!.down = undefined;
    await scan(4);
    expect(await s.sum('do.duration')).toBe(8500);
    expect(await s.sum('do.rowsRead')).toBe(195);
    expect((await buildOverview(s.e, 'acc1', later(4))).cost?.doDurationMissing).toBe(false);
  });

  it('corrects the daily total of a day that was closed while the reads failed', async () => {
    const at = (iso: string) => new Date(iso);
    const opts: FakeOptions = { doUsage: { rows: [{ datetimeHour: '2026-11-09T21:00:00Z', duration: 900 }, { datetimeHour: '2026-11-09T23:00:00Z', duration: 100 }] } };
    const s = await setup(opts);
    const scan = async (iso: string) => {
      await s.e.DB.prepare('UPDATE workers SET bindings = ?1').bind(DO_BINDING).run();
      await s.scan(at(iso));
    };
    await scan('2026-11-09T20:10:00Z');
    opts.doUsage!.down = 503;
    // The day is rolled up two hours after midnight, without the evening's duration.
    await scan('2026-11-10T02:10:00Z');
    expect((await getAccountState(s.e.DB, 'acc1')).rollup_day).toBe('2026-11-09');
    expect(await s.sum('do.duration', 'quota_daily')).toBe(0);
    opts.doUsage!.down = undefined;
    await scan('2026-11-10T04:10:00Z');
    expect(await s.sum('do.duration')).toBe(1000);
    expect(await s.sum('do.duration', 'quota_daily')).toBe(1000);
  });

  it('tries the start of the month again when only that read failed, and then says it is missing', async () => {
    const opts: FakeOptions = { doUsage: { rows: usage, longDown: 504 } };
    const s = await setup(opts);
    const scan = async (h: number) => {
      await s.e.DB.prepare('UPDATE workers SET bindings = ?1').bind(DO_BINDING).run();
      await s.scan(new Date(NOW.getTime() + h * HOUR));
    };
    await scan(0);
    // Today is watched all the same.
    expect(await s.sum('do.duration')).toBe(4000);
    expect((await buildOverview(s.e, 'acc1', NOW)).cost?.doDurationMissing).toBe(true);
    opts.doUsage!.longDown = undefined;
    await scan(1);
    expect(await s.sum('do.duration')).toBe(7000);
    expect((await buildOverview(s.e, 'acc1', NOW)).cost?.doDurationMissing).toBe(false);

    const never = await setup({ doUsage: { rows: usage, longDown: 504 } });
    for (const h of [0, 1, 2]) {
      await never.e.DB.prepare('UPDATE workers SET bindings = ?1').bind(DO_BINDING).run();
      await never.scan(new Date(NOW.getTime() + h * HOUR));
    }
    const state = await getAccountState(never.e.DB, 'acc1');
    expect([state.do_usage_next, state.do_usage_missing]).toEqual(['2026-11-09T14:00:00.000Z', '1']);
  });

  it('takes the usual window when the account refuses the long one', async () => {
    const s = await setup({ doUsage: { rows: usage, maxDays: 3 } });
    await s.scan();
    expect(await s.sum('do.duration')).toBe(4000);
    // It is said that the start of the month is missing, and the refused window is not asked for again.
    expect((await buildOverview(s.e, 'acc1', NOW)).cost?.doDurationMissing).toBe(true);
    expect((await getAccountState(s.e.DB, 'acc1')).do_usage_next).toBe('2026-11-09T12:00:00.000Z');
  });

  it('keeps duration when the account refuses the row counters, and does not ask again that day', async () => {
    const s = await setup({ doUsage: { rows: usage, rejectRows: true } });
    await s.scan();
    expect(await s.sum('do.duration')).toBe(7000);
    expect(await s.sum('do.rowsRead')).toBe(0);
    const state = await getAccountState(s.e.DB, 'acc1');
    expect(state.quota_unavailable).toBe('do-rows');
    // Rows have their own place to go on from, for when the account does return them.
    expect([state.do_usage_next, state.do_rows_next]).toEqual(['2026-11-09T12:00:00.000Z', '2026-11-01T00:00:00.000Z']);
    expect((await buildOverview(s.e, 'acc1', NOW)).cost?.doDurationMissing).toBe(false);
  });

  it('says so in the estimate when the account returns none of it, and the rest still works', async () => {
    const s = await setup({ kvOps: [{ namespaceId: 'ns-used', datetimeHour: '2026-11-09T10:00:00Z', requests: 40 }] });
    await s.e.DB.prepare(`INSERT INTO resources (account, kind, id, name) VALUES ('acc1', 'kv', 'ns-used', 'cache')`).run();
    const r = await s.scan();
    expect(r.subrequests).toBeLessThanOrEqual(42);
    expect(await s.sum('do.duration')).toBe(0);
    expect(await s.sum('kv.read')).toBe(40);
    expect((await buildOverview(s.e, 'acc1', NOW)).cost?.doDurationMissing).toBe(true);
    // Wherever else the estimate is shown, too.
    expect((await buildAnalytics(s.e, 'acc1', '30d', NOW)).cost?.doDurationMissing).toBe(true);
    const digests = await digestData(s.e, NOW, { ...defaultConfig(), plan: 'paid' }, 7);
    expect(renderDigest('t', 'i', digests, { periodLabel: 'p', summary: null }).text).toContain('so the real bill is higher');
  });

  it('is not asked for on an account without Durable Objects', async () => {
    const s = await setup({ doUsage: { rows: usage } });
    await s.e.DB.prepare(`UPDATE workers SET bindings = '[]'`).run();
    await s.scan();
    expect(await s.sum('do.duration')).toBe(0);
  });
});

describe('Durable Object limits and cost', () => {
  it('warns about each free daily limit', () => {
    const at = (quotaToday: CheckInput['quotaToday'], plan: 'free' | 'paid' = 'free') =>
      quotaFindings({ now: NOW, plan, quotaToday } as CheckInput, DEFAULT_THRESHOLDS).map((f) => `${f.code}:${f.severity}`);
    expect(at({ 'do.duration': 12_000 })).toEqual(['free-daily-do-duration:critical']);
    expect(at({ 'do.rowsRead': 3_600_000, 'do.rowsWritten': 75_000 })).toEqual(['free-daily-do-rows-read:warning', 'free-daily-do-rows-written:warning']);
    expect(at({ 'do.duration': 5_000 })).toEqual([]);
    expect(at({ 'do.duration': 500_000 }, 'paid')).toEqual([]);
  });

  it('bills duration past the included 400,000 GB-seconds', () => {
    expect(monthlyCost({ 'do.duration': 400_000 }, {}).total).toBe(5);
    const over = monthlyCost({ 'do.duration': 2_400_000 }, {});
    expect(over.items.find((i) => i.label === 'Durable Object duration')?.amount).toBeCloseTo(25);
  });
});
