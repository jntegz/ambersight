// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { median, projectLimitTime, runChecks, type WorkerStats } from '../src/worker/checks';
import { countRuns } from '../src/worker/cron';
import { mergeInventory } from '../src/worker/scan';

const worker = (over: Partial<WorkerStats> = {}): WorkerStats => ({
  name: 'api',
  requests24h: 1000,
  errors24h: 0,
  requestsPrev: 6000,
  errorsPrev: 0,
  exceeded24h: 0,
  cpuP99Max24h: 2,
  lastHourRequests: 40,
  hourlyMedian7d: 40,
  lastHourCpuUs: 40_000,
  hourlyMedianCpuUs7d: 40_000,
  lastHourSubrequests: 0,
  hourlyMedianSubrequests7d: 0,
  historyHours: 168,
  ...over,
});

const now = new Date('2026-11-09T12:00:00Z');

describe('budget', () => {
  it('stays quiet under 70% of the free limit', () => {
    expect(runChecks({ now, plan: 'free', accountRequestsToday: 69_000, workers: [], crons: null })).toEqual([]);
  });
  it('warns at 70% and projects the limit time', () => {
    const [f] = runChecks({ now, plan: 'free', accountRequestsToday: 70_000, workers: [], crons: null });
    expect(f.severity).toBe('warning');
    expect(f.evidence.projectedLimitAt).toBe('2026-11-09T17:08:34.285Z');
  });
  it('is critical at 90%', () => {
    expect(runChecks({ now, plan: 'free', accountRequestsToday: 95_000, workers: [], crons: null })[0].severity).toBe('critical');
  });
  it('is off on the paid plan', () => {
    expect(runChecks({ now, plan: 'paid', accountRequestsToday: 500_000, workers: [], crons: null })).toEqual([]);
  });
  it('returns null when the limit is not reached today', () => {
    expect(projectLimitTime(now, 10_000)).toBeNull();
  });
});

describe('errors and limits', () => {
  it('flags an error rate above 2% as warning and above 10% as critical', () => {
    const warn = runChecks({ now, plan: 'paid', accountRequestsToday: 0, workers: [worker({ errors24h: 30 })], crons: null });
    expect(warn.map((f) => [f.code, f.severity])).toEqual([['error-rate', 'warning']]);
    const crit = runChecks({ now, plan: 'paid', accountRequestsToday: 0, workers: [worker({ errors24h: 200 })], crons: null });
    expect(crit[0].severity).toBe('critical');
  });
  it('ignores error rates on tiny traffic', () => {
    expect(runChecks({ now, plan: 'paid', accountRequestsToday: 0, workers: [worker({ requests24h: 10, errors24h: 5 })], crons: null })).toEqual([]);
  });
  it('flags resource limit hits and CPU near the free limit', () => {
    const f = runChecks({ now, plan: 'free', accountRequestsToday: 0, workers: [worker({ cpuP99Max24h: 9 })], crons: null });
    expect(f.map((x) => x.code)).toEqual(['cpu-near-limit']);
    const g = runChecks({ now, plan: 'free', accountRequestsToday: 0, workers: [worker({ exceeded24h: 3, cpuP99Max24h: 12 })], crons: null });
    expect(g.map((x) => x.code)).toEqual(['resource-limit']);
  });
});

describe('runaway', () => {
  it('flags a 5x spike with enough history', () => {
    const f = runChecks({ now, plan: 'paid', accountRequestsToday: 0, workers: [worker({ lastHourRequests: 5000, hourlyMedian7d: 400 })], crons: null });
    expect(f[0].code).toBe('traffic-spike');
  });
  it('waits for 72 hours of history', () => {
    const f = runChecks({ now, plan: 'paid', accountRequestsToday: 0, workers: [worker({ lastHourRequests: 5000, hourlyMedian7d: 400, historyHours: 24 })], crons: null });
    expect(f).toEqual([]);
  });
});

describe('cron', () => {
  it('counts expected runs', () => {
    const from = new Date('2026-11-08T11:00:00Z');
    const to = new Date('2026-11-09T11:00:00Z');
    expect(countRuns('0 * * * *', from, to)).toBe(24);
    expect(countRuns('*/15 * * * *', from, to)).toBe(96);
    expect(countRuns('30 8 * * *', from, to)).toBe(1);
    expect(countRuns('0 9 * * mon-fri', from, to)).toBe(1); // Monday 9 Nov only
    expect(countRuns('0 9 * * 7,1', from, to)).toBe(0); // Saturday and Sunday at 9: both outside the window
  });
  it('numbers weekdays as Cloudflare does: 1 is Sunday, 7 is Saturday', () => {
    const sunday = [new Date('2026-11-08T00:00:00Z'), new Date('2026-11-09T00:00:00Z')] as const;
    const monday = [new Date('2026-11-09T00:00:00Z'), new Date('2026-11-10T00:00:00Z')] as const;
    const saturday = [new Date('2026-11-07T00:00:00Z'), new Date('2026-11-08T00:00:00Z')] as const;
    expect([sunday, monday].map((d) => countRuns('0 17 * * 1', ...d))).toEqual([1, 0]);
    expect([sunday, monday].map((d) => countRuns('0 17 * * sun', ...d))).toEqual([1, 0]);
    expect([saturday, sunday, monday].map((d) => countRuns('10 7 * * 2-6', ...d))).toEqual([0, 0, 1]);
    expect([saturday, sunday, monday].map((d) => countRuns('0 0 * * 7', ...d))).toEqual([1, 0, 0]);
    // Not a Cloudflare weekday: refused, so that it is skipped rather than counted on a wrong day.
    expect(() => countRuns('0 0 * * 0', ...sunday)).toThrow(/out of range/);
  });
  it('reads L, W and # in the day fields', () => {
    /** The days of a month on which the expression runs. */
    const days = (expr: string, month: string) => {
      const start = Date.parse(`${month}-01T00:00:00Z`);
      return Array.from({ length: 31 }, (_, i) => new Date(start + i * 86_400_000))
        .filter((d) => d.toISOString().startsWith(month) && countRuns(expr, d, new Date(d.getTime() + 86_400_000)) > 0).map((d) => d.getUTCDate());
    };
    expect(days('0 0 L * *', '2026-10')).toEqual([31]);
    expect(days('59 23 LW * *', '2026-10')).toEqual([30]); // the 31st is a Saturday
    expect(days('59 23 LW * *', '2026-11')).toEqual([30]);
    expect(days('0 18 * * 6L', '2026-11')).toEqual([27]); // the last Friday
    expect(days('0 18 * * friL', '2026-11')).toEqual([27]);
    expect(days('0 0 * * mon#2', '2026-11')).toEqual([9]);
    expect(days('0 0 * * 2#5', '2026-11')).toEqual([30]);
    expect(days('0 0 * * 2#5', '2026-10')).toEqual([]); // October has four Mondays
    expect(days('0 0 15W * *', '2026-11')).toEqual([16]); // the 15th is a Sunday
    expect(days('0 0 1W * *', '2026-08')).toEqual([3]); // the 1st is a Saturday, and July is another month
    expect(days('0 0 31W * *', '2026-11')).toEqual([]);
    expect(days('0 0 1,L * *', '2026-11')).toEqual([1, 30]);
    for (const bad of ['0 0 32W * *', '0 0 0W * *', '0 0 * * 8L', '0 0 * * 2#6', '0 L * * *', '0 0 * L *']) expect(() => countRuns(bad, new Date(0), new Date(3_600_000)), bad).toThrow();
  });
  it('flags missed and failed runs', () => {
    const f = runChecks({ now, plan: 'paid', accountRequestsToday: 0, workers: [], crons: [{ name: 'sync', expected: 24, observed: 21, failures: 1 }] });
    expect(f.map((x) => [x.code, x.severity])).toEqual([['missed-runs', 'critical'], ['failed-runs', 'warning']]);
  });
});

describe('helpers', () => {
  it('median', () => {
    expect(median([])).toBe(0);
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
  });
  it('merges scripts with beta Workers list data', () => {
    const rows = mergeInventory(
      [{ id: 'api', handlers: ['fetch', 'scheduled'], has_modules: true, compatibility_date: '2025-01-01' }],
      [{ name: 'api', subdomain: { enabled: true, previews_enabled: false }, observability: { enabled: true, head_sampling_rate: 1 } }],
      'stamp',
    );
    expect(rows[0]).toMatchObject({ name: 'api', has_modules: 1, workers_dev: 1, previews_enabled: 0, logs_enabled: 1, sampling_rate: 1 });
  });
  it('does not take a static-assets-only Worker for the Service Worker syntax', () => {
    const rows = mergeInventory(
      [
        { id: 'static', handlers: ['fetch'], has_modules: false, has_assets: true },
        { id: 'legacy', handlers: ['fetch'], has_modules: false, has_assets: false },
        { id: 'legacy-no-field', handlers: ['fetch'], has_modules: false },
        { id: 'app', handlers: ['fetch'], has_modules: true, has_assets: true },
      ],
      [],
      'stamp',
    );
    expect(rows.map((r) => [r.name, r.has_modules])).toEqual([['static', null], ['legacy', 0], ['legacy-no-field', 0], ['app', 1]]);
  });
});
