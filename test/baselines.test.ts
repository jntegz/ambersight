// What each number is compared with: a Worker's own history, the schedule's own limit, the deploy
// before the problem started, and lists read to their end.
// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../src/shared/config';
import { CfClient } from '../src/worker/cf';
import { runChecks, type CheckInput, type WorkerMeta, type WorkerStats } from '../src/worker/checks';
import { countRuns, hourlyAtMost } from '../src/worker/cron';
import { getAccountState, upsertAccount } from '../src/worker/db';
import type { Env } from '../src/worker/env';
import { baseline, cronStats, loadFacts, runScan } from '../src/worker/scan';
import { createD1 } from './d1';
import { answer, fakeFetch, NOW } from './fixtures';

const H = 3_600_000;
const hour = (hours: number) => `${new Date(NOW.getTime() + hours * H).toISOString().slice(0, 13)}:00:00Z`;
const worker = (over: Partial<WorkerStats> = {}): WorkerStats => ({
  name: 'api', requests24h: 10_000, errors24h: 0, requestsPrev: 60_000, errorsPrev: 0, exceeded24h: 0, cpuP99Max24h: 2,
  lastHourRequests: 400, hourlyMedian7d: 400, lastHourCpuUs: 0, hourlyMedianCpuUs7d: 0, lastHourSubrequests: 0, hourlyMedianSubrequests7d: 0,
  historyHours: 168, activeHours: 160, ...over,
});
const meta = (over: Partial<WorkerMeta> = {}): WorkerMeta => ({
  name: 'api', groups: [], handlers: ['fetch'], hasModules: true, compatibilityDate: '2026-09-01', compatibilityFlags: [], usageModel: null, bindings: [],
  workersDev: false, previewsEnabled: false, logsEnabled: false, samplingRate: null, logpush: false, deployedOn: hour(-200), listed: true, deployments: [], ...over,
});
const check = (over: Partial<CheckInput>) => runChecks({ now: NOW, plan: 'paid', accountRequestsToday: 0, workers: [], crons: null, ...over });
const codes = (over: Partial<CheckInput>) => check(over).map((f) => f.code);

afterEach(() => vi.unstubAllGlobals());

describe('how long a Worker is known', () => {
  async function facts(rows: { script: string; hour: string; requests: number }[], firstSeen = hour(-24 * 30)) {
    const db = createD1();
    await db.batch([
      upsertAccount(db, { id: 'acc1' }, NOW),
      ...[...new Set(rows.map((r) => r.script))].map((s) => db.prepare(`INSERT INTO workers (account, name, first_seen, last_seen, handlers) VALUES ('acc1', ?1, ?2, ?2, '["fetch"]')`).bind(s, firstSeen)),
      ...rows.map((r) => db.prepare(`INSERT INTO metrics_hourly (account, script, hour, requests, errors) VALUES ('acc1', ?1, ?2, ?3, 0)`).bind(r.script, r.hour, r.requests)),
    ]);
    return loadFacts(db, 'acc1', NOW, defaultConfig(), await getAccountState(db, 'acc1'), null, null);
  }

  it('counts the hours that passed, not the hours with traffic', async () => {
    const nightly = [6, 5, 4, 3, 2, 1].map((d) => ({ script: 'nightly', hour: hour(-24 * d), requests: 60_000 }));
    const f = await facts([...nightly, { script: 'nightly', hour: hour(-1), requests: 60_000 }]);
    expect(f.stats[0].historyHours).toBeGreaterThan(72);
    expect(check({ workers: f.stats }).filter((x) => x.module === 'runaway')).toEqual([]);
  });

  it('compares a Worker that runs in office hours only with its own hours', async () => {
    const office = [6, 5, 4, 3, 2].flatMap((d) => [3, 2, 1].map((h) => ({ script: 'office', hour: hour(-24 * d - h), requests: 200 })));
    const f = await facts([...office, { script: 'office', hour: hour(-1), requests: 5000 }]);
    expect(check({ workers: f.stats }).map((x) => x.code)).toContain('traffic-spike');
  });

  it('is new while neither its first hour nor its first scan is three days back', async () => {
    const f = await facts([{ script: 'fresh', hour: hour(-5), requests: 10 }, { script: 'fresh', hour: hour(-1), requests: 60_000 }], hour(-5));
    expect(check({ workers: f.stats }).map((x) => x.code)).toContain('new-worker-burst');
  });

  it('holds one that had no traffic to the absolute number, not to 5x nothing', () => {
    const quiet = { historyHours: 168, activeHours: 1, hourlyMedian7d: 0 };
    expect(codes({ workers: [worker({ ...quiet, lastHourRequests: 5000 })] })).toEqual([]);
    const [f] = check({ workers: [worker({ ...quiet, lastHourRequests: 80_000 })] });
    expect(f).toMatchObject({ code: 'new-worker-burst', severity: 'critical' });
    expect(f.message).toContain('had almost no traffic this week');
  });
});

describe('a loop that goes on', () => {
  /** A Worker and a KV namespace known for a month, hardly used, that began to loop `hours` ago. */
  async function looping(hours: number, quiet: { ago: number; n: number }[], level = 120_000) {
    const db = createD1();
    const rows = [...quiet.map((q) => ({ hour: hour(-q.ago), n: q.n })), ...Array.from({ length: hours }, (_, i) => ({ hour: hour(-1 - i), n: level }))];
    await db.batch([
      upsertAccount(db, { id: 'acc1' }, NOW),
      db.prepare(`INSERT INTO workers (account, name, first_seen, last_seen, handlers) VALUES ('acc1', 'api', ?1, ?1, '["fetch"]')`).bind(hour(-24 * 30)),
      ...rows.flatMap((r) => [
        db.prepare(`INSERT INTO metrics_hourly (account, script, hour, requests, errors, cpu_time_us, subrequests) VALUES ('acc1', 'api', ?1, ?2, 0, ?3, ?2)`).bind(r.hour, r.n, r.n * 1000),
        db.prepare(`INSERT INTO resource_hourly (account, kind, resource, hour, ops) VALUES ('acc1', 'kv', 'ns', ?1, ?2)`).bind(r.hour, r.n),
      ]),
    ]);
    const f = await loadFacts(db, 'acc1', NOW, defaultConfig(), await getAccountState(db, 'acc1'), null, null);
    return check({ workers: f.stats, resources: f.resources }).map((x) => x.code).filter((c) => /burst|spike/.test(c)).sort();
  }
  const HARDLY = [{ ago: 100, n: 20 }, { ago: 120, n: 20 }];
  const NOW_AND_THEN = [90, 100, 110, 120, 130].map((ago) => ({ ago, n: 20 }));

  it.each([1, 2, 3, 10, 48, 70])('is still reported after %i hours, by the absolute number', async (hours) => {
    expect(await looping(hours, HARDLY)).toEqual(['new-resource-burst-kv-ns', 'new-worker-burst']);
  });
  it.each([1, 3, 10, 48, 70])('is still reported after %i hours, against the hours before it', async (hours) => {
    expect(await looping(hours, NOW_AND_THEN)).toEqual(['cpu-spike', 'ops-spike-kv-ns', 'subrequest-spike', 'traffic-spike']);
  });
  it('is the usual level once it has held for three days', async () => {
    expect(await looping(80, HARDLY)).toEqual([]);
  });
  it('is the same loop when it pauses for an hour', () => {
    const ago = [1, 2, 3, 4, 6, 7, 8, 100, 110, 120];
    expect(baseline(1000, ago.map((a) => (a === 4 ? 5 : a < 100 ? 1000 : 10)), ago, 5)).toEqual({ usual: 10, hours: 3 });
  });
});

describe('ordinary traffic', () => {
  const every = (step: number, n: (ago: number) => number) => Array.from({ length: Math.floor(167 / step) }, (_, i) => (i + 1) * step).map((ago) => ({ ago, n: n(ago) }));
  const of = (last: number, rows: { ago: number; n: number }[]) => baseline(last, rows.map((r) => r.n), rows.map((r) => r.ago), 5);

  it('has the baseline it had: steady, once every few hours, or once a day', () => {
    expect(of(400, every(1, () => 400))).toEqual({ usual: 400, hours: 167 });
    expect(of(400, every(3, () => 400))).toEqual({ usual: 400, hours: 55 });
    expect(of(60_000, every(24, () => 60_000))).toEqual({ usual: 60_000, hours: 6 });
  });
  it('is compared with the same hour of other days when the day is busier than the night', () => {
    // Busy from 5 hours ago on, as on every day.
    expect(of(1000, every(1, (ago) => (ago % 24 <= 5 ? 1000 : 50))).usual).toBe(1000);
  });
  it('is not a spike in the third hour of a working day', () => {
    const office = every(1, () => 200).filter((r) => r.ago % 24 < 8 && (r.ago >= 24 || r.ago < 3));
    expect(of(210, office).usual).toBe(200);
  });
});

describe('the usual error rate', () => {
  it('of a Worker that had no errors is still something to compare with', () => {
    const [f] = check({ workers: [worker({ errors24h: 150 })] });
    expect(f).toMatchObject({ code: 'error-baseline', severity: 'warning' });
    expect(f.message).toBe('The error rate is 1.5%. This Worker had no errors in the 6 days before.');
  });
  it('needs enough requests before, and enough errors now', () => {
    expect(codes({ workers: [worker({ errors24h: 150, requestsPrev: 40 })] })).toEqual([]);
    expect(codes({ workers: [worker({ errors24h: 9, requests24h: 1000 })] })).toEqual([]);
    // 60 clean requests do not show that one in a hundred never fails.
    expect(codes({ workers: [worker({ errors24h: 150, requestsPrev: 60 })] })).toEqual([]);
  });
});

describe('the deploy before a problem', () => {
  const hours24 = (bad: number, over: { requests?: number; errors?: number }) =>
    Array.from({ length: 24 }, (_, i) => ({ hour: hour(i - 24), requests: 400, errors: 0, ...(i >= 24 - bad ? over : {}) }));
  const deployed = (hoursAgo: number) => [meta({ deployments: [{ id: 'd1', createdOn: new Date(Date.parse(hour(-hoursAgo)) - 10 * 60_000).toISOString() }] })];

  it('is found for a rise in errors that stays under the plain error rate check', () => {
    const w = worker({ errors24h: 30, requests24h: 9600, hours24: hours24(5, { errors: 6 }) });
    const [f] = check({ workers: [{ ...w, errors24h: 60 }], meta: deployed(5) });
    expect(f).toMatchObject({ code: 'error-baseline', severity: 'critical', evidence: { deployId: 'd1' } });
  });
  it('is found hours into a spike, not only in its first hour', () => {
    const w = worker({ lastHourRequests: 9000, hours24: hours24(4, { requests: 9000 }) });
    expect(check({ workers: [w], meta: deployed(4) })[0]).toMatchObject({ code: 'traffic-spike', evidence: { deployId: 'd1' } });
    // A deploy in the middle of a spike did not start it.
    expect(check({ workers: [w], meta: deployed(1) })[0].evidence.deployId).toBeUndefined();
  });
});

describe('runs missed or failed in a row', () => {
  const window = [new Date('2026-11-09T00:00:00Z'), new Date('2026-11-09T06:00:00Z')] as const;
  const runs = (perHour: (h: number) => [number, number]) => new Map(Array.from({ length: 6 }, (_, h) => {
    const [n, failures] = perHour(h);
    return [`2026-11-09T0${h}:00:00Z`, { runs: n, failures, cpu_max_ms: null }] as const;
  }));
  const bad = (expr: string, perHour: (h: number) => [number, number]) => cronStats('job', [expr], runs(perHour), ...window)!.consecutiveBad;

  it('are not made up from two single misses in an hour of sixty runs', () => {
    expect(bad('* * * * *', (h) => [h === 5 ? 58 : 60, 0])).toBe(1);
    expect(codes({ crons: [cronStats('job', ['* * * * *'], runs((h) => [h === 5 ? 58 : 60, 0]), ...window)!] })).toEqual(['missed-runs']);
    expect(check({ crons: [cronStats('job', ['* * * * *'], runs((h) => [h === 5 ? 58 : 60, 0]), ...window)!] })[0].severity).toBe('warning');
  });
  it('are certain when the whole hour is bad, or most of it', () => {
    expect(bad('* * * * *', (h) => [h === 5 ? 0 : 60, 0])).toBe(60);
    expect(bad('*/5 * * * *', (h) => [12, h === 5 ? 11 : 0])).toBe(6);
  });
  it('count as before for an hourly schedule', () => {
    expect(bad('0 * * * *', (h) => [h >= 4 ? 0 : 1, 0])).toBe(2);
    expect(bad('0 * * * *', (h) => [1, h >= 3 ? 1 : 0])).toBe(3);
    expect(bad('0 * * * *', (h) => [h === 2 ? 0 : 1, 0])).toBe(0);
  });
});

describe('a single run missed here and there', () => {
  const from = new Date('2026-11-08T11:00:00Z');
  const to = new Date('2026-11-09T11:00:00Z');
  /** A day of runs as scheduled, but for the ones missing at some hours of the day. */
  const found = (exprs: string[], missing: Record<number, number> = {}, failures = 0) => {
    const runs = new Map<string, { runs: number; failures: number; cpu_max_ms: null }>();
    for (let t = from.getTime(); t < to.getTime(); t += 3_600_000) {
      const due = exprs.reduce((n, x) => n + countRuns(x, new Date(t), new Date(t + 3_600_000)), 0);
      runs.set(`${new Date(t).toISOString().slice(0, 13)}:00:00Z`, { runs: due - (missing[new Date(t).getUTCHours()] ?? 0), failures: t === from.getTime() ? failures : 0, cpu_max_ms: null });
    }
    return check({ crons: [cronStats('job', exprs, runs, from, to)!] });
  };
  const each = (hours: number[], n = 1) => Object.fromEntries(hours.map((h) => [h, n]));

  it('is nothing to report for a schedule that runs again within half an hour', () => {
    expect(found(['* * * * *'], each([1, 5, 9, 14]))).toEqual([]);
    expect(found(['*/5 * * * *'], each([5]))).toEqual([]);
    expect(found(['*/15 * * * *'], each([5]))).toEqual([]);
    expect(found(['*/30 * * * *'], each([5]))).toEqual([]);
    expect(found(['*/15 9-17 * * *'], each([10]))).toEqual([]);
  });
  it('is reported when it is more than one in a hundred, or two in one hour', () => {
    expect(found(['* * * * *'], each(Array.from({ length: 15 }, (_, h) => h))).map((f) => [f.code, f.severity])).toEqual([['missed-runs', 'warning']]);
    expect(found(['*/15 * * * *'], each([5, 9])).map((f) => f.code)).toEqual(['missed-runs']);
    expect(found(['* * * * *'], each([5], 2)).map((f) => f.code)).toEqual(['missed-runs']);
  });
  it('is reported for a job that runs once an hour or less', () => {
    for (const expr of ['0 * * * *', '0 */6 * * *', '30 2 * * *', '0 9-17 * * *']) expect(found([expr], each([12, 2])).map((f) => f.code), expr).toEqual(['missed-runs']);
  });
  it('is reported when it can have been a daily job among frequent runs', () => {
    const [f] = found(['* * * * *', '0 * * * *', '15 4 * * *'], each([4]));
    expect(f).toMatchObject({ code: 'missed-runs', severity: 'warning', evidence: { expected: 1465, observed: 1464, mayBe: '15 4 * * *' } });
    expect(f.message).toContain('1 scheduled run was missed in the last 24 hours');
    expect(f.message).toContain('04:00 UTC');
    // In any other hour it was one of the frequent ones.
    expect(found(['* * * * *', '0 * * * *', '15 4 * * *'], each([5]))).toEqual([]);
  });
  it('says nothing about runs that failed', () => {
    expect(found(['* * * * *'], each([5]), 1).map((f) => f.code)).toEqual(['failed-runs']);
  });
});

describe('the CPU limit of a scheduled run on Paid', () => {
  const cron = (hourly: boolean, cpuMaxMs: number, cpuLimitMs: number | null = null) =>
    check({ crons: [{ name: 'api', expected: 24, observed: 24, failures: 0, cpuMaxMs, hourlyAtMost: hourly }], meta: [meta({ cpuLimitMs })] }).filter((f) => f.code === 'cron-cpu-near-limit');

  it('is 15 minutes with an hour or more between runs, and 30 seconds otherwise', () => {
    expect(cron(true, 60_000)).toEqual([]);
    expect(cron(true, 850_000)[0].evidence.limitMs).toBe(900_000);
    expect(cron(true, 850_000)[0].action).not.toContain('raise limits.cpu_ms');
    expect(cron(false, 28_000)[0].evidence.limitMs).toBe(30_000);
    expect(cron(true, 110_000, 120_000)[0].evidence.limitMs).toBe(120_000);
  });
  it('goes by the schedule', () => {
    expect(['0 * * * *', '30 3 * * *', '15 */6 * * 2-6'].map(hourlyAtMost)).toEqual([true, true, true]);
    expect(['*/15 * * * *', '0,30 3 * * *', '* * * * *', 'nonsense'].map(hourlyAtMost)).toEqual([false, false, false, false]);
  });
});

describe('lists longer than one page', () => {
  const client = (respond: NonNullable<Parameters<typeof fakeFetch>[0]>['respond']) => {
    const f = fakeFetch({ respond });
    vi.stubGlobal('fetch', f.fn);
    return new CfClient('t', 'acc1');
  };
  const many = (n: number) => Array.from({ length: n }, (_, i) => i);

  it('are read to the end for every kind of storage', async () => {
    const page = <T>(all: T[], q: URLSearchParams, dflt: number, max: number) => {
      const size = Math.min(Number(q.get('per_page') ?? dflt), max);
      const n = Number(q.get('page') ?? 1);
      return answer(all.slice((n - 1) * size, n * size), { page: n, per_page: size, total_count: all.length });
    };
    const cf = client((path, _body, q, headers) => {
      if (headers.has('cf-r2-jurisdiction')) return answer({ buckets: [] });
      if (path.endsWith('/storage/kv/namespaces')) return page(many(1200).map((i) => ({ id: `ns${i}`, title: `kv-${i}` })), q, 20, 1000);
      if (path.endsWith('/d1/database')) return page(many(1100).map((i) => ({ uuid: `db${i}`, name: `d1-${i}` })), q, 1000, 10_000);
      if (path.endsWith('/queues')) return page(many(130).map((i) => ({ queue_id: `q${i}`, queue_name: `queue-${i}` })), q, 100, 500);
      if (path.endsWith('/r2/buckets')) {
        const size = Math.min(Number(q.get('per_page') ?? 20), 1000);
        const from = Number(q.get('cursor') ?? 0);
        const next = from + size < 1050 ? String(from + size) : undefined;
        return answer({ buckets: many(1050).slice(from, from + size).map((i) => ({ name: `bucket-${i}` })) }, { per_page: size, ...(next ? { cursor: next } : {}) });
      }
    });
    const { items, failed, partial } = await cf.storage();
    const count = (kind: string) => new Set(items.filter((i) => i.kind === kind).map((i) => i.id)).size;
    expect([count('kv'), count('d1'), count('r2'), count('queues')]).toEqual([1200, 1100, 1050, 130]);
    expect([failed, partial]).toEqual([[], []]);
  });

  it('say so when they are longer than a scan reads, and nothing stored is then deleted', async () => {
    const e: Env = { DB: createD1(), ASSETS: {} as Fetcher, CF_API_TOKEN: 't', ADMIN_PASSPHRASE: 'correct horse battery' };
    await upsertAccount(e.DB, { id: 'acc1' }, NOW).run();
    await e.DB.prepare(`INSERT INTO resources (account, kind, id, name) VALUES ('acc1', 'queues', 'far', 'beyond the last page')`).run();
    vi.stubGlobal('fetch', fakeFetch({ respond: (path, _b, q) => (path.endsWith('/queues')
      ? answer(many(100).map((i) => ({ queue_id: `q${Number(q.get('page')) * 1000 + i}`, queue_name: `queue-${i}` }))) : undefined) }).fn);
    const r = await runScan(e, NOW, { account: 'acc1' });
    expect(r.warnings.join(' ')).toContain('Storage lists longer than Ambersight reads: Queues');
    expect(await e.DB.prepare(`SELECT COUNT(*) AS n FROM resources WHERE kind = 'queues'`).first('n')).toBe(501);
  });
});

describe('an answer cut off at the row limit', () => {
  /** 210 Workers with traffic in each of 48 hours: more rows than one answer holds. */
  const all = Array.from({ length: 48 }, (_, h) => Array.from({ length: 210 }, (_, w) => ({ scriptName: `w${w}`, datetimeHour: hour(h - 47) }))).flat();
  const respond = (path: string, body: string) => {
    if (path !== '/graphql') return undefined;
    const { query, variables } = JSON.parse(body) as { query: string; variables: { since: string; until: string } };
    if (!query.includes('totals: ')) return undefined;
    const rows = all.filter((r) => Date.parse(r.datetimeHour) >= Date.parse(variables.since) && Date.parse(r.datetimeHour) < Date.parse(variables.until)).slice(0, 10_000)
      .map((r) => ({ dimensions: r, sum: { requests: 1, errors: 0, subrequests: 0, cpuTimeUs: 1 }, quantiles: { cpuTimeP99: 1 } }));
    return new Response(JSON.stringify({ data: { viewer: { accounts: [{ totals: rows, limits: [] }] } }, errors: null }));
  };

  it('is read again in halves until every row is there', async () => {
    vi.stubGlobal('fetch', fakeFetch({ respond }).fn);
    const cf = new CfClient('t', 'acc1');
    cf.maySplit = () => true;
    const { hourly } = await cf.invocations(new Date(NOW.getTime() - 48 * H), NOW);
    expect(new Set(hourly.map((r) => `${r.script}|${r.hour}`)).size).toBe(all.length);
    expect(hourly).toHaveLength(all.length);
    expect([cf.calls, [...cf.cutOff]]).toEqual([3, []]);
  });
  it('is reported when there are no calls to spare', async () => {
    vi.stubGlobal('fetch', fakeFetch({ respond }).fn);
    const cf = new CfClient('t', 'acc1');
    const { hourly } = await cf.invocations(new Date(NOW.getTime() - 48 * H), NOW);
    expect([hourly.length, cf.calls, [...cf.cutOff]]).toEqual([10_000, 1, ['Requests']]);
  });
});

describe('the audit log', () => {
  it('shows a new member from days ago however much else happened since', async () => {
    const db = createD1();
    const at = (h: number) => new Date(NOW.getTime() - h * H).toISOString();
    await upsertAccount(db, { id: 'acc1' }, NOW).run();
    const add = (id: string, when: string, action: string, type: string, resource: string) => db
      .prepare(`INSERT INTO audit_events (account, id, at, action, resource_type, resource_id) VALUES ('acc1', ?1, ?2, ?3, ?4, ?5)`).bind(id, when, action, type, resource);
    await db.batch([
      add('member', at(100), 'create', 'member', 'm1'), add('token', at(90), 'create', 'api_token', 't1'),
      ...Array.from({ length: 400 }, (_, i) => add(`e${i}`, at(10 + i / 100), 'update', 'script', 'api')),
      add('recent', at(2), 'update', 'script', 'api'),
    ]);
    const f = await loadFacts(db, 'acc1', NOW, defaultConfig(), {}, null, null);
    const ids = f.changes.audit.map((a) => a.id);
    expect(ids).toEqual(expect.arrayContaining(['member', 'token', 'recent']));
    expect(ids[0]).toBe('recent');
  });
});
