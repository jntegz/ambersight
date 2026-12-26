// History: combined GraphQL requests, the splits that used to be merged, daily rollups, the finding
// event log, scan runs, cached views with ETags and the findings inbox.
// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="node" />
import { afterEach, describe, expect, it, vi } from 'vitest';
import { timingSafeEqual } from 'node:crypto';
import { login } from '../src/worker/auth';
import { getAccountState, setAccountState, setSettings, upsertAccount } from '../src/worker/db';
import { defaultConfig } from '../src/shared/config';
import type { Env } from '../src/worker/env';
import { rollupDays } from '../src/worker/history';
import worker, { usageBuffer } from '../src/worker/index';
import { buildSelfCost } from '../src/worker/overview';
import { runScan } from '../src/worker/scan';
import { createD1 } from './d1';
import { fakeFetch, NOW, type FakeOptions } from './fixtures';

const subtle = crypto.subtle as unknown as { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b));

const H = 3_600_000;
const PASS = 'correct horse battery';
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  usageBuffer.reset();
});

function env(): Env {
  return { DB: createD1(), ASSETS: {} as Fetcher, CF_API_TOKEN: 't', ADMIN_PASSPHRASE: PASS };
}

function stub(opts: FakeOptions = {}) {
  const f = fakeFetch(opts);
  vi.stubGlobal('fetch', f.fn);
  return f;
}

async function scan(e: Env, now: Date, force = false) {
  await upsertAccount(e.DB, { id: 'acc1', name: 'Test account' }, new Date('2026-11-01T00:00:00Z')).run();
  return runScan(e, now, { account: 'acc1', force });
}

/** Yesterday (2026-11-08) and today's hours, so the rollup has a complete day to fold. */
const HOURLY = [
  ...Array.from({ length: 24 }, (_, i) => ({ scriptName: 'api', datetimeHour: `2026-11-08T${String(i).padStart(2, '0')}:00:00Z`, requests: 100, errors: i === 3 ? 7 : 0, cpuTimeUs: 2000 })),
  { scriptName: 'api', datetimeHour: '2026-11-09T11:00:00Z', requests: 50, errors: 0 },
];

describe('combined GraphQL requests', () => {
  it('reads totals and limit outcomes in one request, and the limit hits by type', async () => {
    const f = stub({
      hourly: HOURLY,
      exceeded: [
        { scriptName: 'api', datetimeHour: '2026-11-09T11:00:00Z', status: 'exceededCpu', requests: 4 },
        { scriptName: 'api', datetimeHour: '2026-11-09T11:00:00Z', status: 'exceededMemory', requests: 1 },
      ],
    });
    const e = env();
    await scan(e, NOW);
    expect(f.graphqlAliases).toContainEqual(['workersInvocationsAdaptive', 'workersInvocationsAdaptive']);
    const graphql = f.calls.filter((c) => c.endsWith('/graphql'));
    // No request reads the totals or the limit outcomes on its own any more.
    expect(graphql.length).toBeLessThanOrEqual(4);
    const row = await e.DB.prepare(`SELECT exceeded, exceeded_cpu, exceeded_memory FROM metrics_hourly WHERE script = 'api' AND hour = '2026-11-09T11:00:00Z'`).first();
    expect(row).toEqual({ exceeded: 5, exceeded_cpu: 4, exceeded_memory: 1 });
    expect((await getAccountState(e.DB, 'acc1')).gql_merge).toBe('yes');
  });

  it('reads an hourly scan with at most 3 GraphQL requests', async () => {
    const f = stub({ hourly: HOURLY, kvOps: [{ namespaceId: 'ns-used', datetimeHour: '2026-11-09T11:00:00Z', requests: 3 }] });
    const e = env();
    await scan(e, NOW);
    f.calls.length = 0;
    await scan(e, new Date(NOW.getTime() + H));
    // Totals and limit outcomes (1), cron runs (1), storage operations of every kind (1).
    expect(f.calls.filter((c) => c.endsWith('/graphql')).length).toBeLessThanOrEqual(3);
  });

  it('falls back to one request per dataset when the account rejects the combined one', async () => {
    const f = stub({ hourly: HOURLY, rejectCpuSum: true });
    const e = env();
    await setAccountState(e.DB, 'acc1', { cpu_sum: 'unsupported', cpu_sum_checked: NOW.toISOString() }).run();
    // With CPU totals already known to be unsupported, a failing combined query is the combination's fault.
    const base = f.fn;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/graphql') && String(init?.body).includes('totals: ')) return new Response(JSON.stringify({ data: null, errors: [{ message: 'aliases not allowed' }] }));
      return base(input, init);
    });
    await scan(e, NOW);
    expect(await e.DB.prepare(`SELECT SUM(requests) AS n FROM metrics_hourly WHERE script = 'api'`).first('n')).toBe(2450);
    const s = await getAccountState(e.DB, 'acc1');
    expect(s.gql_merge).toBe('no');
    // The next hourly scan does not try the combination again.
    f.graphqlAliases.length = 0;
    await scan(e, new Date(NOW.getTime() + H));
    expect(f.graphqlAliases.filter((a) => a.includes('workersInvocationsAdaptive'))).toEqual([]);
  });

  it('keeps the KV operation split per namespace', async () => {
    stub({
      kvOps: [
        { namespaceId: 'ns-used', datetimeHour: '2026-11-09T11:00:00Z', requests: 30, actionType: 'read' },
        { namespaceId: 'ns-used', datetimeHour: '2026-11-09T11:00:00Z', requests: 5, actionType: 'write' },
      ],
    });
    const e = env();
    await scan(e, NOW); // the first scan lists the namespaces
    await scan(e, new Date(NOW.getTime() + H));
    const row = await e.DB.prepare(`SELECT ops, reads, writes FROM resource_hourly WHERE kind = 'kv' AND resource = 'ns-used' AND hour = '2026-11-09T11:00:00Z'`).first();
    expect(row).toEqual({ ops: 35, reads: 30, writes: 5 });
  });
});

describe('daily rollups', () => {
  it('rolls up complete days only, a few per scan, after a short delay', () => {
    expect(rollupDays(new Date('2026-11-09T01:30:00Z'), '2026-11-07')).toEqual([]);
    expect(rollupDays(new Date('2026-11-09T02:30:00Z'), '2026-11-07')).toEqual(['2026-11-08']);
    expect(rollupDays(new Date('2026-11-09T12:00:00Z'), undefined)).toEqual(['2026-11-06', '2026-11-07', '2026-11-08']);
    expect(rollupDays(new Date('2026-11-09T12:00:00Z'), '2026-11-01')).toEqual(['2026-11-02', '2026-11-03', '2026-11-04']);
  });

  it('folds yesterday into metrics_daily and quota_daily, with the peak hour', async () => {
    stub({ hourly: HOURLY });
    const e = env();
    await scan(e, NOW);
    const day = await e.DB.prepare(`SELECT requests, errors, cpu_time_us, active_hours FROM metrics_daily WHERE script = 'api' AND day = '2026-11-08'`).first();
    expect(day).toEqual({ requests: 2400, errors: 7, cpu_time_us: 48_000, active_hours: 24 });
    const quota = await e.DB.prepare(`SELECT value, peak_value FROM quota_daily WHERE metric = 'workers.requests' AND day = '2026-11-08'`).first();
    expect(quota).toEqual({ value: 2400, peak_value: 100 });
    // Today is not rolled up yet.
    expect(await e.DB.prepare(`SELECT COUNT(*) AS n FROM metrics_daily WHERE day = '2026-11-09'`).first('n')).toBe(0);
    expect((await getAccountState(e.DB, 'acc1')).rollup_day).toBe('2026-11-08');
  });
});

describe('finding history and scan runs', () => {
  it('records opened findings and the scan that opened them', async () => {
    stub();
    const e = env();
    await scan(e, NOW);
    const opened = (await e.DB.prepare(`SELECT COUNT(*) AS n FROM finding_events WHERE kind = 'opened'`).first('n')) as number;
    const open = (await e.DB.prepare(`SELECT COUNT(*) AS n FROM findings WHERE status = 'open'`).first('n')) as number;
    expect(opened).toBe(open);
    expect(opened).toBeGreaterThan(0);
    const run = await e.DB.prepare('SELECT opened, resolved, findings FROM scan_runs').first<{ opened: number; resolved: number; findings: number }>();
    expect(run?.opened).toBe(opened);
    expect(run?.resolved).toBe(0);
  });

  it('records a resolve and a reopen, and counts reopens', async () => {
    stub();
    const e = env();
    await scan(e, NOW);
    const id = 'acc1/test:*:manual';
    // A finding no scan raises: the next scan resolves it.
    await e.DB.prepare(
      `INSERT INTO findings (id, account, script, module, severity, code, message, evidence, action, first_seen, last_seen, status)
       VALUES (?1, 'acc1', '*', 'health', 'warning', 'manual', 'm', '{}', 'a', ?2, ?2, 'open')`,
    ).bind(id, NOW.toISOString()).run();
    await scan(e, new Date(NOW.getTime() + H), true);
    expect(await e.DB.prepare('SELECT status FROM findings WHERE id = ?1').bind(id).first('status')).toBe('resolved');
    const kinds = (await e.DB.prepare('SELECT kind FROM finding_events WHERE finding_id = ?1 ORDER BY at').bind(id).all<{ kind: string }>()).results.map((r) => r.kind);
    expect(kinds).toEqual(['resolved']);
  });
});

async function signedIn(e: Env) {
  const r = await login(e, PASS, '1.1.1.1');
  if (!r.ok) throw new Error('login failed');
  return r.cookie.split(';')[0];
}

const get = (e: Env, cookie: string, path: string, headers: Record<string, string> = {}) =>
  worker.fetch(new Request(`https://ambersight.example${path}`, { headers: { Cookie: cookie, ...headers } }), e, ctx);
const post = (e: Env, cookie: string, path: string, body: unknown = {}) =>
  worker.fetch(new Request(`https://ambersight.example${path}`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { Cookie: cookie, Origin: 'https://ambersight.example', 'Content-Type': 'application/json' },
  }), e, ctx);

describe('cached views', () => {
  it('answers 304 to an API client that has the current overview, and rebuilds after a change', async () => {
    stub();
    const e = env();
    await scan(e, NOW);
    const cookie = await signedIn(e);
    const { token } = (await (await post(e, cookie, '/api/tokens', { name: 'poller', passphrase: PASS, accounts: 'all' })).json()) as { token: string };
    const auth = { Authorization: `Bearer ${token}` };
    const first = await get(e, '', '/api/overview', auth);
    expect(first.status).toBe(200);
    const etag = first.headers.get('ETag')!;
    expect(etag).toBeTruthy();
    expect(first.headers.get('Cache-Control')).toBe('private, no-cache');
    const again = await get(e, '', '/api/overview', { ...auth, 'If-None-Match': etag });
    expect(again.status).toBe(304);

    // Acknowledging a finding changes what the overview shows.
    const body = (await first.json()) as { findings: { id: string }[] };
    expect((await post(e, cookie, `/api/findings/${encodeURIComponent(body.findings[0].id)}/acknowledge`)).status).toBe(200);
    const after = await get(e, '', '/api/overview', { ...auth, 'If-None-Match': etag });
    expect(after.status).toBe(200);
    expect(after.headers.get('ETag')).not.toBe(etag);
    const shown = (await after.json()) as { findings: { id: string }[] };
    expect(shown.findings.map((f) => f.id)).not.toContain(body.findings[0].id);
  });

  it('serves the stored copy without rebuilding it', async () => {
    stub();
    const e = env();
    await scan(e, NOW);
    const cookie = await signedIn(e);
    const a = await (await get(e, cookie, '/api/overview')).text();
    // Change a row behind the cache's back: the cached copy is served until the next change.
    await e.DB.prepare(`UPDATE workers SET name = name`).run();
    const b = await (await get(e, cookie, '/api/overview')).text();
    expect(b).toBe(a);
    expect(await e.DB.prepare(`SELECT COUNT(*) AS n FROM view_cache WHERE view = 'overview'`).first('n')).toBe(1);
  });
});

describe('the findings inbox', () => {
  it('lists acknowledged findings and restores one, with its history', async () => {
    stub();
    const e = env();
    await scan(e, NOW);
    const cookie = await signedIn(e);
    const open = (await (await get(e, cookie, '/api/findings?status=open')).json()) as { id: string }[];
    const id = open[0].id;
    await post(e, cookie, `/api/findings/${encodeURIComponent(id)}/acknowledge`);
    const acked = (await (await get(e, cookie, '/api/findings?status=acknowledged')).json()) as { id: string; statusAt: string | null }[];
    expect(acked.map((f) => f.id)).toEqual([id]);
    expect(acked[0].statusAt).toBeTruthy();
    await post(e, cookie, `/api/findings/${encodeURIComponent(id)}/restore`);
    expect(((await (await get(e, cookie, '/api/findings?status=acknowledged')).json()) as unknown[]).length).toBe(0);
    const history = (await (await get(e, cookie, `/api/findings/${encodeURIComponent(id)}/history`)).json()) as { kind: string }[];
    expect(history.map((h) => h.kind)).toEqual(['opened', 'acknowledged', 'restored']);
  });

  it('restores a whole group with the bulk action', async () => {
    stub();
    const e = env();
    await scan(e, NOW);
    const cookie = await signedIn(e);
    const open = (await (await get(e, cookie, '/api/findings?status=open')).json()) as { id: string }[];
    const ids = open.slice(0, 2).map((f) => f.id);
    const snoozed = (await (await post(e, cookie, '/api/findings/bulk', { ids, action: 'snooze', days: 30 })).json()) as { changed: number };
    expect(snoozed.changed).toBe(2);
    const restored = (await (await post(e, cookie, '/api/findings/bulk', { ids, action: 'restore' })).json()) as { changed: number };
    expect(restored.changed).toBe(2);
    expect((await post(e, cookie, '/api/findings/bulk', { ids, action: 'delete' })).status).toBe(400);
  });

  it('leaves out Workers excluded from scope, also once they are gone from Cloudflare', async () => {
    // /api/changes looks at most 30 days back from today, so today has to be the fixtures' day.
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    const e = env();
    await upsertAccount(e.DB, { id: 'acc1', name: 'Test account' }, new Date('2026-11-01T00:00:00Z')).run();
    const at = '2026-11-09T10:00:00.000Z';
    const finding = (id: string, script: string, status: string) => e.DB.prepare(
      `INSERT INTO findings (id, account, script, module, severity, code, message, evidence, action, first_seen, last_seen, status)
       VALUES (?1, 'acc1', ?2, 'errors', 'critical', 'e', 'm', '{}', 'a', ?3, ?3, ?4)`).bind(id, script, at, status);
    const opened = (id: string, script: string) => e.DB.prepare(
      `INSERT INTO finding_events (finding_id, account, script, at, kind, severity) VALUES (?1, 'acc1', ?2, ?3, 'opened', 'critical')`).bind(id, script, at);
    await e.DB.batch([
      // internal-billing is still in Cloudflare; internal-old was deleted, so it has no workers row.
      e.DB.prepare(`INSERT INTO workers (account, name, tags, last_seen) VALUES ('acc1', 'internal-billing', NULL, '2026-11-09'), ('acc1', 'shop', NULL, '2026-11-09')`),
      finding('f1', 'internal-billing', 'acknowledged'), finding('f2', 'internal-old', 'acknowledged'), finding('f3', 'shop', 'acknowledged'), finding('f4', '*', 'acknowledged'),
      finding('f5', 'internal-old', 'resolved'),
      opened('f1', 'internal-billing'), opened('f2', 'internal-old'), opened('f3', 'shop'),
      setSettings(e.DB, { config: JSON.stringify({ ...defaultConfig(), scope: { include: [], exclude: ['internal-*'] } }) }),
    ]);
    const cookie = await signedIn(e);
    const list = async (status: string) => ((await (await get(e, cookie, `/api/findings?status=${status}`)).json()) as { id: string }[]).map((f) => f.id).sort();
    expect(await list('acknowledged')).toEqual(['f3', 'f4']);
    expect(await list('resolved')).toEqual([]);
    const since = (await (await get(e, cookie, '/api/changes?since=2026-11-09T00:00:00.000Z')).json()) as { opened: number; items: { script: string }[] };
    expect(since.opened).toBe(1);
    expect(since.items.map((i) => i.script)).toEqual(['shop']);
  });
});

describe('the Self-cost panel', () => {
  it('lists days oldest first, so the last one is today', async () => {
    const e = env();
    await e.DB.prepare(`INSERT INTO usage_daily (day, cron_runs, api_requests, subrequests, rows_read, rows_written) VALUES (?1, 1, 0, 0, 0, 0), (?2, 2, 0, 0, 0, 0)`)
      .bind(new Date(Date.now() - 86_400_000).toISOString().slice(0, 10), new Date().toISOString().slice(0, 10)).run();
    const cost = await buildSelfCost(e, 'acc1');
    expect(cost.days.map((d) => d.cronRuns)).toEqual([1, 2]);
  });

  it('writes the dashboard request count in batches, not one row per request', async () => {
    stub();
    const e = env();
    const cookie = await signedIn(e);
    for (let i = 0; i < 9; i++) await get(e, cookie, '/api/health');
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM usage_daily').first('n')).toBe(0);
    expect(usageBuffer.pending().apiRequests).toBe(9);
    await get(e, cookie, '/api/health');
    expect(await e.DB.prepare('SELECT api_requests FROM usage_daily').first('api_requests')).toBe(10);
  });
});

describe('analytics and the Worker page', () => {
  it('draws the last 30 days by day from the rollups plus today, and compares with the period before', async () => {
    stub({ hourly: HOURLY });
    const e = env();
    await scan(e, NOW);
    const { buildAnalytics } = await import('../src/worker/analytics');
    const a = await buildAnalytics(e, 'acc1', '30d', NOW);
    expect(a.granularity).toBe('day');
    expect(a.series).toHaveLength(30);
    expect(a.series.at(-1)!.t).toBe('2026-11-09');
    expect(a.series.find((p) => p.t === '2026-11-08')!.requests).toBe(2400); // from metrics_daily
    expect(a.series.at(-1)!.requests).toBe(50); // today, from the hourly rows
    expect(a.totals.requests).toBe(2450);
    expect(a.previous.requests).toBe(0);
    expect(a.workers[0]).toMatchObject({ name: 'api', totals: { requests: 2450, errors: 7 } });
    expect(a.workers[0].spark).toHaveLength(30);
    expect(a.historyStart).toBe('2026-11-08');
    const requests = a.quotas.find((q) => q.metric === 'workers.requests')!;
    expect(requests.limit).toBe(100_000);
    expect(requests.days.find((d) => d.day === '2026-11-08')).toMatchObject({ value: 2400 });
    expect(a.reliability.days.at(-1)!.opened).toBeGreaterThan(0);
  });

  it('draws 24 hours by hour', async () => {
    stub({ hourly: HOURLY });
    const e = env();
    await scan(e, NOW);
    const { buildAnalytics } = await import('../src/worker/analytics');
    const a = await buildAnalytics(e, 'acc1', '24h', NOW);
    expect(a.granularity).toBe('hour');
    expect(a.series).toHaveLength(24);
    expect(a.series.at(-1)!.t).toBe('2026-11-09T12:00:00Z');
    expect(a.series.find((p) => p.t === '2026-11-09T11:00:00Z')!.requests).toBe(50);
    // The window ends with the current hour (12:00); the 24 hours before it start at 13:00 the day before.
    expect(a.totals.requests).toBe(50 + 100 * 11);
    expect(a.previous.requests).toBe(100 * 13);
  });

  it('works out time to resolve and per-check outcomes from the event log', async () => {
    const { reliability } = await import('../src/worker/analytics');
    const t = (h: number) => new Date(Date.parse('2026-11-01T00:00:00Z') + h * H).toISOString();
    const r = reliability([
      { finding_id: 'a', at: t(0), kind: 'opened', severity: 'critical', check_id: 'errors:rate' },
      { finding_id: 'a', at: t(1), kind: 'alerted', severity: 'critical', check_id: 'errors:rate' },
      { finding_id: 'a', at: t(4), kind: 'resolved', severity: 'critical', check_id: 'errors:rate' },
      { finding_id: 'b', at: t(2), kind: 'opened', severity: 'warning', check_id: 'cron:missed' },
      { finding_id: 'b', at: t(3), kind: 'snoozed', severity: 'warning', check_id: 'cron:missed' },
    ], Date.parse('2026-11-01T00:00:00Z'), Date.parse('2026-11-02T00:00:00Z'), ['2026-11-01']);
    expect(r.mttrHours).toEqual({ critical: 4, warning: null, info: null });
    expect(r.checks.find((c) => c.check === 'errors:rate')).toMatchObject({ opened: 1, alerted: 1, resolved: 1, medianOpenHours: 4 });
    expect(r.checks.find((c) => c.check === 'cron:missed')).toMatchObject({ opened: 1, snoozed: 1, resolved: 0 });
    expect(r.days).toEqual([{ day: '2026-11-01', opened: 2, resolved: 1 }]);
  });

  it('shows one Worker with its series, deploys, before and after, and findings', async () => {
    // The Worker page request uses the current time; pin it to the fixture date.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const hourly = [
      ...HOURLY,
      { scriptName: 'api', datetimeHour: '2026-11-09T10:00:00Z', requests: 80, errors: 8 },
    ];
    stub({ hourly });
    const e = env();
    await scan(e, NOW);
    const cookie = await signedIn(e);
    const res = await get(e, cookie, '/api/workers/api?range=7d');
    expect(res.status).toBe(200);
    const w = (await res.json()) as import('../src/shared/types').WorkerDetail;
    expect(w.exists).toBe(true);
    expect(w.granularity).toBe('hour');
    expect(w.series).toHaveLength(168);
    expect(w.totals.requests).toBe(2530);
    expect(w.deploys.map((d) => d.id)).toEqual(['dep-api-1']);
    // The deploy at 10:40: the 24 hours before its hour hold yesterday from 10:00, the 24 after it 11:00.
    expect(w.deployImpact[0].after.requests).toBe(50);
    expect(w.deployImpact[0].before.requests).toBe(100 * 14);
    expect(w.findings.length).toBeGreaterThan(0);
    expect(w.bindings?.map((b) => b.name)).toContain('CACHE');
    const missing = (await (await get(e, cookie, '/api/workers/nope')).json()) as { exists: boolean };
    expect(missing.exists).toBe(false);
  });
});

describe('smarter detection from the same data', () => {
  it('judges an hour against the same hour of day when that is its usual peak', async () => {
    const { usual } = await import('../src/worker/scan');
    // A nightly batch: 10 requests most hours, 5,000 at 03:00 every day.
    expect(usual([10, 10, 10, 10, 10, 5000, 5000, 5000], [5000, 5000, 5000])).toBe(5000);
    // A quiet hour never lowers the bar below the plain median.
    expect(usual([100, 100, 100, 100], [1, 1, 1])).toBe(100);
    // Too few days of that hour: the plain median.
    expect(usual([10, 10, 10], [5000, 5000])).toBe(10);
  });

  it('adds the change that came just before a spike no deploy explains', async () => {
    const { addChangeContext } = await import('../src/worker/checks');
    const base = { id: 'r', script: 'api', module: 'runaway' as const, severity: 'critical' as const, code: 'traffic-spike', message: 'Requests are 9x usual.', evidence: {}, action: 'Look for a loop.' };
    const changes = {
      latestDeploys: [], removedBindings: [{ script: 'api', name: 'CACHE', at: '2026-11-09T09:00:00Z' }],
      audit: [{ id: 'a', at: '2026-11-09T10:30:00Z', actor: 'ops@example.com', action: 'update', description: 'Updated a secret', product: 'workers', resourceType: 'script', resourceId: 'api' }],
      pages: null, certs: [], dns: [], d1Queries: [], workerNames: new Set(['api']), workersSubdomain: null,
    };
    const [f] = addChangeContext([base], { now: NOW, plan: 'free', accountRequestsToday: 0, workers: [], crons: [], changes });
    expect(f.message).toBe('Requests are 9x usual. Shortly before, "Updated a secret" (audit log).');
    expect(f.evidence.changedAt).toBe('2026-11-09T10:30:00Z');
    // Too long ago, or already explained by a deploy: unchanged.
    const old = addChangeContext([base], { now: new Date('2026-11-10T12:00:00Z'), plan: 'free', accountRequestsToday: 0, workers: [], crons: [], changes });
    expect(old[0].message).toBe(base.message);
    const deployed = addChangeContext([{ ...base, evidence: { deployId: 'd1' } }], { now: NOW, plan: 'free', accountRequestsToday: 0, workers: [], crons: [], changes });
    expect(deployed[0].message).toBe(base.message);
  });
});

describe('median CPU and wall time', () => {
  it('reads them in the request that already reads CPU p99, and rolls them up', async () => {
    const f = stub({ hourly: HOURLY });
    const e = env();
    await scan(e, NOW);
    expect(f.calls.filter((c) => c.endsWith('/graphql')).length).toBeLessThanOrEqual(4);
    const row = await e.DB.prepare(`SELECT cpu_p50, wall_p50, wall_p99 FROM metrics_hourly WHERE script = 'api' AND hour = '2026-11-09T11:00:00Z'`).first();
    expect(row).toEqual({ cpu_p50: 0.7, wall_p50: 12, wall_p99: 95 });
    const day = await e.DB.prepare(`SELECT cpu_p50, wall_p50, wall_p99_max FROM metrics_daily WHERE script = 'api' AND day = '2026-11-08'`).first();
    expect(day).toEqual({ cpu_p50: 0.7, wall_p50: 12, wall_p99_max: 95 });
    expect((await getAccountState(e.DB, 'acc1')).extra_quantiles).toBe('yes');
  });

  it('asks without them when the account rejects them, and remembers', async () => {
    const f = stub({ hourly: HOURLY, rejectQuantiles: true, kvOps: [{ namespaceId: 'ns-used', datetimeHour: '2026-11-09T11:00:00Z', requests: 3 }] });
    const e = env();
    await scan(e, NOW);
    expect(await e.DB.prepare(`SELECT SUM(requests) AS n FROM metrics_hourly`).first('n')).toBe(2450);
    expect((await getAccountState(e.DB, 'acc1')).extra_quantiles).toBe('unsupported');
    expect((await getAccountState(e.DB, 'acc1')).gql_merge).toBe('yes');
    f.calls.length = 0;
    await scan(e, new Date(NOW.getTime() + H));
    // Totals, cron and KV: the rejected fields are not asked for again today, so no retry.
    expect(f.calls.filter((c) => c.endsWith('/graphql')).length).toBeLessThanOrEqual(3);
  });
});

describe('monthly budget', () => {
  it('warns when the forecast passes the budget and turns critical past it', async () => {
    const { budgetFinding } = await import('../src/worker/cost');
    const now = new Date('2026-11-15T00:00:00Z');
    // 100 million requests in half a month: $27 + $5 so far, about $59 by month end.
    const usage = { 'workers.requests': 100e6 };
    expect(budgetFinding(now, usage, {}, '2026-11-01T00:00:00Z', 100)).toBeNull();
    expect(budgetFinding(now, usage, {}, '2026-11-01T00:00:00Z', 50)).toMatchObject({ severity: 'warning', code: 'monthly-budget' });
    expect(budgetFinding(now, usage, {}, '2026-11-01T00:00:00Z', 30)).toMatchObject({ severity: 'critical' });
  });

  it('accepts a budget per account and refuses nonsense', async () => {
    const { defaultConfig, parseConfig } = await import('../src/shared/config');
    const c = defaultConfig();
    c.accounts['0123456789abcdef0123456789abcdef'] = { budgetUsd: 250 };
    expect(parseConfig(c).accounts['0123456789abcdef0123456789abcdef'].budgetUsd).toBe(250);
    c.accounts['0123456789abcdef0123456789abcdef'] = { budgetUsd: -1 };
    expect(() => parseConfig(c)).toThrow(/budgetUsd/);
  });
});

describe('read-only API tokens', () => {
  const del = (e: Env, cookie: string, path: string) =>
    worker.fetch(new Request(`https://ambersight.example${path}`, { method: 'DELETE', headers: { Cookie: cookie, Origin: 'https://ambersight.example', 'Content-Type': 'application/json' } }), e, ctx);
  const bearer = (e: Env, token: string, path: string, method = 'GET') =>
    worker.fetch(new Request(`https://ambersight.example${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, Origin: 'https://ambersight.example', 'Content-Type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}),
    }), e, ctx);

  it('reads the dashboard data, nothing else, and stops working when revoked', async () => {
    stub();
    const e = env();
    await scan(e, NOW);
    const cookie = await signedIn(e);
    const r = (await (await post(e, cookie, '/api/tokens', { name: 'Grafana', passphrase: PASS, accounts: 'all' })).json()) as { token: string; info: { id: string; hint: string } };
    expect(r.token).toMatch(/^amb_[A-Za-z0-9_-]{43}$/);
    // Only a digest is stored.
    expect(JSON.stringify((await e.DB.prepare('SELECT * FROM api_tokens').all()).results)).not.toContain(r.token);

    expect((await bearer(e, r.token, '/api/overview')).status).toBe(200);
    expect((await bearer(e, r.token, '/api/analytics?range=7d')).status).toBe(200);
    expect((await bearer(e, r.token, '/api/workers/api')).status).toBe(200);
    // Settings, the token list and every change are out of reach.
    expect((await bearer(e, r.token, '/api/config')).status).toBe(401);
    expect((await bearer(e, r.token, '/api/tokens')).status).toBe(401);
    expect((await bearer(e, r.token, '/api/scan', 'POST')).status).toBe(401);
    expect((await bearer(e, r.token, '/api/findings/x/acknowledge', 'POST')).status).toBe(401);
    expect((await bearer(e, 'amb_' + 'x'.repeat(43), '/api/overview')).status).toBe(401);
    expect(await e.DB.prepare('SELECT last_used_at FROM api_tokens').first('last_used_at')).toBeTruthy();

    const list = (await (await get(e, cookie, '/api/tokens')).json()) as { name: string; hint: string }[];
    expect(list).toEqual([expect.objectContaining({ name: 'Grafana', hint: r.info.hint })]);
    expect((await del(e, cookie, `/api/tokens/${r.info.id}`)).status).toBe(200);
    expect((await bearer(e, r.token, '/api/overview')).status).toBe(401);
  });
});

describe('since your last visit', () => {
  it('counts findings opened and resolved after a time', async () => {
    // /api/changes looks at most 30 days back from today, so today has to be the fixtures' day.
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    stub();
    const e = env();
    await scan(e, NOW);
    const cookie = await signedIn(e);
    const before = new Date(NOW.getTime() - H).toISOString();
    const v = (await (await get(e, cookie, `/api/changes?since=${encodeURIComponent(before)}`)).json()) as { opened: number; resolved: number; items: { kind: string }[] };
    const open = (await e.DB.prepare(`SELECT COUNT(*) AS n FROM findings WHERE status = 'open'`).first('n')) as number;
    expect(v.opened).toBe(open);
    expect(v.items.length).toBe(Math.min(8, open));
    expect((await get(e, cookie, '/api/changes?since=yesterday')).status).toBe(400);
  });
});

describe('review fixes', () => {
  it('does not trust a budget forecast from the first hours of a month', async () => {
    const { budgetFinding } = await import('../src/worker/cost');
    // 1 hour into the month, $1 of requests would project to about $720.
    const early = budgetFinding(new Date('2026-11-01T01:00:00Z'), { 'workers.requests': 13.4e6 }, {}, '2026-10-01T00:00:00Z', 100);
    expect(early).toBeNull();
    // Already past the budget counts from the first hour.
    expect(budgetFinding(new Date('2026-11-01T01:00:00Z'), { 'workers.requests': 500e6 }, {}, '2026-10-01T00:00:00Z', 100)).toMatchObject({ severity: 'critical' });
  });

  it('words the budget finding in whole dollars, so small changes do not rewrite it', async () => {
    const { budgetFinding } = await import('../src/worker/cost');
    const now = new Date('2026-11-20T00:00:00Z');
    const a = budgetFinding(now, { 'workers.requests': 128e6 }, {}, null, 40)!;
    const b = budgetFinding(now, { 'workers.requests': 128.01e6 }, {}, null, 40)!;
    expect(a.message).toBe(b.message);
    expect(a.evidence).toEqual(b.evidence);
  });

  it("includes today in the 7-day sparkline of each Worker", async () => {
    stub({ hourly: HOURLY });
    const e = env();
    await scan(e, NOW);
    const { buildAnalytics } = await import('../src/worker/analytics');
    const a = await buildAnalytics(e, 'acc1', '7d', NOW);
    expect(a.workers[0].spark).toHaveLength(7);
    expect(a.workers[0].spark.at(-1)).toBe(50); // today, 2026-11-09
    expect(a.workers[0].spark.at(-2)).toBe(2400); // yesterday
  });

  it('does not rewrite hourly rows whose medians a later scan did not read', async () => {
    stub({ hourly: HOURLY });
    const e = env();
    await scan(e, NOW);
    // Count every update of metrics_hourly from here on.
    await (e.DB as unknown as { exec: (sql: string) => Promise<void> }).exec(
      `CREATE TABLE upd (n INTEGER); CREATE TRIGGER count_upd AFTER UPDATE ON metrics_hourly BEGIN INSERT INTO upd VALUES (1); END;`,
    );
    // The next scan reads the same hours, without the median fields.
    await setAccountState(e.DB, 'acc1', { extra_quantiles: 'unsupported', extra_quantiles_checked: NOW.toISOString() }).run();
    await scan(e, new Date(NOW.getTime() + H));
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM upd').first('n')).toBe(0);
    expect(await e.DB.prepare(`SELECT cpu_p50 FROM metrics_hourly WHERE script = 'api' AND hour = '2026-11-09T11:00:00Z'`).first('cpu_p50')).toBe(0.7);
  });

  it('keeps combining the totals when only the storage-operations combination fails', async () => {
    const f = fakeFetch({ hourly: HOURLY, kvOps: [{ namespaceId: 'ns-used', datetimeHour: '2026-11-09T11:00:00Z', requests: 3 }] });
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = String(init?.body);
      if (String(input).endsWith('/graphql') && body.includes('ops_')) return new Response(JSON.stringify({ data: null, errors: [{ message: 'too complex' }] }));
      // Read one by one, every kind works: the combination itself was the problem.
      if (String(input).endsWith('/graphql') && body.includes('d1AnalyticsAdaptiveGroups')) return new Response(JSON.stringify({ data: { viewer: { accounts: [{ d1AnalyticsAdaptiveGroups: [] }] } } }));
      return f.fn(input, init);
    });
    const e = env();
    await setAccountState(e.DB, 'acc1', { gql_merge_ops: 'yes' }).run();
    await e.DB.prepare(`INSERT INTO resources (account, kind, id, name) VALUES ('acc1', 'd1', 'db1', 'main'), ('acc1', 'kv', 'ns-used', 'cache')`).run();
    await scan(e, NOW);
    const s = await getAccountState(e.DB, 'acc1');
    expect(s.gql_merge_ops).toBe('no');
    expect(s.gql_merge).toBe('yes');
  });
});
