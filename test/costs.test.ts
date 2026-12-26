// What a month costs at list price, and what the pages say when they show only part of a period.
// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { defaultConfig } from '../src/shared/config';
import type { QuotaMetric } from '../src/shared/limits';
import { buildAnalytics } from '../src/worker/analytics';
import { loggingFindings, type CheckInput, type WorkerMeta, type WorkerStats } from '../src/worker/checks';
import { budgetFinding, monthlyCost } from '../src/worker/cost';
import { configFrom, getSettings, setAccountState, setSettings, upsertAccount } from '../src/worker/db';
import { digestData } from '../src/worker/digest';
import type { Env } from '../src/worker/env';
import { deprecationFindings } from '../src/worker/hygiene';
import { buildOverview, buildTimeline } from '../src/worker/overview';
import { createD1 } from './d1';
import { NOW } from './fixtures';

const DAY = 86_400_000;
const at = (ms: number) => `${new Date(NOW.getTime() + ms).toISOString().slice(0, 13)}:00:00Z`;
const item = (c: ReturnType<typeof monthlyCost>, label: string) => c.items.find((i) => i.label === label)?.amount;

/** A Paid account with the cost estimate on. */
async function account(seed: (db: Env['DB']) => D1PreparedStatement[], firstMetrics = at(-20 * DAY)) {
  const DB = createD1();
  const config = defaultConfig();
  config.modules.cost = true;
  config.accounts.acc1 = { ...config.accounts.acc1, plan: 'paid' } as (typeof config.accounts)[string];
  await DB.batch([
    upsertAccount(DB, { id: 'acc1' }, NOW),
    setSettings(DB, { config: JSON.stringify(config) }),
    setAccountState(DB, 'acc1', { first_metrics_at: firstMetrics }),
    ...seed(DB),
  ]);
  return { DB, PLAN: 'paid' } as unknown as Env;
}
const usage = (db: Env['DB'], metric: QuotaMetric, hour: string, value: number) =>
  db.prepare(`INSERT INTO quota_hourly (account, metric, hour, value) VALUES ('acc1', ?1, ?2, ?3)`).bind(metric, hour, value);

describe('prices', () => {
  it('charges the R2 price of the day', () => {
    const at = (day: string) => item(monthlyCost({}, { r2: 110e9 }, new Date(day)), 'R2 storage');
    expect(at('2027-03-14T12:00:00Z')).toBeCloseTo(1.5);
    expect(at('2027-03-15T00:00:00Z')).toBeCloseTo(1.85);
  });

  it('rounds Durable Object usage up to the next million, and nothing else', () => {
    expect(item(monthlyCost({ 'do.duration': 900_000 }, {}), 'Durable Object duration')).toBeCloseTo(12.5);
    expect(item(monthlyCost({ 'do.requests': 2_000_001 }, {}), 'Durable Object requests')).toBeCloseTo(0.3);
    expect(monthlyCost({ 'do.duration': 400_000 }, {}).total).toBe(5);
    expect(item(monthlyCost({ 'workers.requests': 10_500_000 }, {}), 'Workers requests')).toBeCloseTo(0.15);
  });

  it('adds the storage of logs to what they cost', () => {
    const input: CheckInput = {
      now: NOW, plan: 'paid', accountRequestsToday: 0, crons: null,
      workers: [{ name: 'api', requests24h: 2_000_000 } as WorkerStats],
      meta: [{ name: 'api', logsEnabled: true, samplingRate: 1, bindings: [], handlers: [] } as unknown as WorkerMeta],
    };
    // 3 GB a day: 90 GB taken in, 40 past the included 50, and 21 GB kept, 11 past the included 10.
    expect(loggingFindings(input)[0].message).toContain('$11.10 a month');
  });
});

describe('the free Workers AI allocation, which is per day', () => {
  // NOW is in November: one day far over the free 10,000 neurons, the others below them.
  const month = (db: Env['DB']) => [2, 3, 4, 5].map((d) => usage(db, 'ai.neurons', `2026-11-0${d}T10:00:00Z`, d === 4 ? 110_000 : 9_000));

  it('is not made up for by quiet days: overview, analytics and digest', async () => {
    const e = await account(month);
    const cost = 100 * 0.011;
    expect((await buildOverview(e, 'acc1', NOW)).cost?.monthToDate).toBeCloseTo(5 + cost, 2);
    expect((await buildAnalytics(e, 'acc1', '30d', NOW)).cost?.months.at(-1)?.amount).toBeCloseTo(5 + cost, 2);
    const [digest] = await digestData(e, NOW, configFrom(await getSettings(e.DB)), 7);
    expect(digest.cost?.monthToDate).toBeCloseTo(5 + cost, 2);
  });
});

describe('cost per Worker on a new install', () => {
  it('is scaled from the days there is history for', async () => {
    // The first scan was this midnight and read the two days before it. One million requests a day
    // are 30 million a month: 9 dollars.
    const from = Date.parse('2026-11-07T00:00:00Z');
    const hours = Math.floor((NOW.getTime() - from) / 3_600_000);
    const e = await account((db) => Array.from({ length: hours }, (_, h) =>
      db.prepare(`INSERT INTO metrics_hourly (account, script, hour, requests, errors) VALUES ('acc1', 'api', ?1, ?2, 0)`)
        .bind(`${new Date(from + h * 3_600_000).toISOString().slice(0, 13)}:00:00Z`, 1e6 / 24)), '2026-11-09T00:00:00Z');
    const perWorker = (await buildAnalytics(e, 'acc1', '30d', NOW)).cost!.perWorker;
    expect(perWorker[0].amount).toBeGreaterThan(8.5);
    expect(perWorker[0].amount).toBeLessThan(9.5);
    const top = (await buildOverview(e, 'acc1', NOW)).cost!.topWorkers;
    expect(top[0].amount).toBeGreaterThan(8);
    expect(top[0].amount).toBeLessThan(10);
  });
});

describe('a timeline that was cut off', () => {
  const deploys = (count: number) => (db: Env['DB']) => Array.from({ length: count }, (_, i) =>
    db.prepare(`INSERT INTO deployments (account, script, id, created_on) VALUES ('acc1', 'api', ?1, ?2)`).bind(`v${i}`, new Date(Date.now() - (i + 1) * 60_000).toISOString()));

  it('marks the oldest deploy it holds', async () => {
    const list = await buildTimeline(await account(deploys(301)), 'acc1', 14);
    expect(list).toHaveLength(300);
    expect(list.filter((x) => x.moreBefore).map((x) => x.id)).toEqual(['v299']);
  });
  it('marks nothing when everything is there', async () => {
    const list = await buildTimeline(await account(deploys(300)), 'acc1', 14);
    expect(list).toHaveLength(300);
    expect(list.some((x) => x.moreBefore)).toBe(false);
  });
});

describe('compatibility flags that a date made the default', () => {
  const flagged = (flags: string[], date: string) => deprecationFindings(NOW, [
    { name: 'api', groups: [], handlers: ['fetch'], hasModules: true, compatibilityDate: date, compatibilityFlags: flags, bindings: [], deployments: [], listed: true } as unknown as WorkerMeta,
  ], () => defaultConfig().thresholds).filter((f) => f.code === 'redundant-flags').map((f) => String(f.evidence.flags)).join();

  it('names the ones of late 2026, from their date on', () => {
    for (const [flag, date, before] of [['enable_request_signal', '2026-11-17', '2026-11-16'], ['new_module_registry', '2026-11-17', '2026-11-16'], ['temporal', '2026-12-01', '2026-11-30']]) {
      expect(flagged([flag], date)).toContain(flag);
      expect(flagged([flag], before)).not.toContain(flag);
    }
  });
  it('leaves the module registry flag of a Python Worker alone', () => {
    expect(flagged(['python_workers', 'new_module_registry'], '2026-12-01')).not.toContain('new_module_registry');
  });
});

it('still finds a budget passed by Workers AI alone', () => {
  expect(budgetFinding(new Date('2026-11-20T00:00:00Z'), { 'ai.neurons': 2e6 }, {}, '2026-11-01T00:00:00Z', 20)).toMatchObject({ severity: 'critical' });
});
