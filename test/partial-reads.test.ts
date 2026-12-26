// A read of Cloudflare that fails or comes back incomplete is not an empty answer: it must neither
// overwrite what is stored nor resolve a finding, and what it missed is read by a later scan.
// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAccountState, setAccountState, upsertAccount } from '../src/worker/db';
import type { Env } from '../src/worker/env';
import { buildResources } from '../src/worker/resources';
import { runScan } from '../src/worker/scan';
import { defaultConfig } from '../src/shared/config';
import { createD1 } from './d1';
import { answer, down, fakeFetch, fleet, NOW, refused, type FakeOptions } from './fixtures';

const H = 3_600_000;
const at = (hours: number) => new Date(NOW.getTime() + hours * H);
const hour = (hours: number) => `${at(hours).toISOString().slice(0, 13)}:00:00Z`;

function stub(opts: FakeOptions = {}) {
  const f = fakeFetch(opts);
  vi.stubGlobal('fetch', f.fn);
  return f;
}
async function setup(): Promise<Env> {
  const DB = createD1();
  await upsertAccount(DB, { id: 'acc1' }, NOW).run();
  return { DB, ASSETS: {} as Fetcher, CF_API_TOKEN: 't', ADMIN_PASSPHRASE: 'correct horse battery' };
}
const scan = (e: Env, hours = 0) => runScan(e, at(hours), { account: 'acc1', force: true });
/** Status of every finding whose ID starts with `prefix`, by the part after the account. */
async function status(e: Env, prefix: string): Promise<Record<string, string>> {
  const { results } = await e.DB.prepare(`SELECT substr(id, length(account) + 2) AS id, status FROM findings ORDER BY id`).all<{ id: string; status: string }>();
  return Object.fromEntries(results.filter((r) => r.id.startsWith(prefix)).map((r) => [r.id, r.status]));
}
const workerRow = (e: Env, name: string) => e.DB.prepare('SELECT * FROM workers WHERE name = ?1').bind(name).first<Record<string, unknown>>();

afterEach(() => vi.unstubAllGlobals());

const project = (n: number, over: Record<string, unknown> = {}) => ({ name: `site-${n}`, subdomain: `site-${n}.pages.dev`, domains: [], ...over });
/** A Pages listing served ten at a time, like Cloudflare's, and CNAME records of example.com. */
const pagesAccount = (projects: unknown[], targets: string[], failFrom = Infinity): FakeOptions['respond'] => (path, _body, q) => {
  if (path === '/accounts/acc1/pages/projects') {
    const page = Number(q.get('page') ?? 1);
    if (page >= failFrom) return down();
    return answer(projects.slice((page - 1) * 10, page * 10), { page, per_page: 10, total_count: projects.length, total_pages: Math.ceil(projects.length / 10) });
  }
  if (path === '/zones/z1/dns_records') return answer(targets.map((content, i) => ({ id: `rec${i}`, name: `h${i}.example.com`, content })));
};

describe('DNS records pointing at Pages', () => {
  it('reads every page of projects before it calls one missing', async () => {
    const e = await setup();
    stub({ respond: pagesAccount(Array.from({ length: 42 }, (_, i) => project(i + 1)), ['site-41.pages.dev', 'deleted.pages.dev']) });
    await scan(e);
    expect(Object.keys(await status(e, 'security:*:dangling-pages'))).toEqual(['security:*:dangling-pages-rec1']);
  });

  it('goes by the address Cloudflare gave the project, not by its name', async () => {
    const e = await setup();
    stub({ respond: pagesAccount([project(1, { name: 'shop', subdomain: 'shop-4xy.pages.dev' })], ['shop-4xy.pages.dev', 'main.shop-4xy.pages.dev']) });
    await scan(e);
    expect(await status(e, 'security:*:dangling-pages')).toEqual({});
  });

  it('says nothing new, and resolves nothing, on a list it could not read to the end', async () => {
    const e = await setup();
    const all = Array.from({ length: 25 }, (_, i) => project(i + 1));
    stub({ respond: pagesAccount(all, ['deleted.pages.dev']) });
    await scan(e);
    expect(await status(e, 'security:*:dangling-pages')).toEqual({ 'security:*:dangling-pages-rec0': 'open' });
    stub({ respond: pagesAccount(all, ['deleted.pages.dev', 'site-25.pages.dev'], 3) });
    await scan(e, 26);
    expect(await status(e, 'security:*:dangling-pages')).toEqual({ 'security:*:dangling-pages-rec0': 'open' });
  });
});

describe('a list longer than a scan reads', () => {
  const failed = (n: number) => project(n, { latest_deployment: { id: `d${n}`, created_on: hour(-5), environment: 'production', latest_stage: { name: 'build', status: 'failure' } } });
  const stored = async (e: Env) => (await e.DB.prepare(`SELECT id FROM resources WHERE kind = 'pages'`).all<{ id: string }>()).results.length;

  it('keeps a project it no longer reaches for some days, and then lets go of it and its findings', async () => {
    const e = await setup();
    const all = Array.from({ length: 105 }, (_, i) => failed(i + 1));
    stub({ respond: pagesAccount(all.slice(0, 100), []) });
    await scan(e);
    expect(await stored(e)).toBe(100);
    const gone = 'pages:*:deploy-failed-site-100';
    expect((await status(e, gone))[gone]).toBe('open');
    // site-100 was deleted, and the account has more projects than the ten pages a scan reads on Free.
    stub({ respond: pagesAccount([...all.slice(0, 99), ...all.slice(100)], []) });
    // Each of these comes with an inventory.
    for (const h of [27, 54, 81]) {
      await scan(e, h);
      expect(await stored(e)).toBe(101);
      expect((await status(e, gone))[gone]).toBe('open');
    }
    await scan(e, 108);
    expect(await stored(e)).toBe(100);
    expect((await status(e, gone))[gone]).toBe('resolved');
    expect((await status(e, 'pages:*:deploy-failed-site-99'))['pages:*:deploy-failed-site-99']).toBe('open');
  });

  it('starts counting again for one that was listed in between', async () => {
    const e = await setup();
    const all = Array.from({ length: 105 }, (_, i) => failed(i + 1));
    const swapped = [...all.slice(0, 99), all[100], all[99], ...all.slice(101)];
    stub({ respond: pagesAccount(all, []) });
    await scan(e);
    for (const [i, list] of [swapped, swapped, all, swapped, swapped].entries()) {
      stub({ respond: pagesAccount(list, []) });
      await scan(e, 27 * (i + 1));
    }
    expect((await status(e, 'pages:*:deploy-failed-site-100'))['pages:*:deploy-failed-site-100']).toBe('open');
  });
});

describe('a check that is switched off while its data is incomplete', () => {
  const off = (e: Env, module: 'cron' | 'security') => {
    const config = defaultConfig();
    config.modules[module] = false;
    return e.DB.prepare(`INSERT INTO settings (key, value) VALUES ('config', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(JSON.stringify(config)).run();
  };

  it('closes what it found about DNS records', async () => {
    const e = await setup();
    const all = Array.from({ length: 25 }, (_, i) => project(i + 1));
    stub({ respond: pagesAccount(all, ['deleted.pages.dev']) });
    await scan(e);
    await off(e, 'security');
    stub({ respond: pagesAccount(all, ['deleted.pages.dev'], 3) });
    await scan(e, 26);
    expect(await status(e, 'security:*:dangling-pages')).toEqual({ 'security:*:dangling-pages-rec0': 'resolved' });
  });

  it('closes what it found about the number of schedules', async () => {
    const e = await setup();
    const five = Array.from({ length: 5 }, (_, i) => ({ cron: `${i} 3 * * *` }));
    const crons: FakeOptions['respond'] = (path) => (path === '/accounts/acc1/workers/scripts/cron-job/schedules' ? answer({ schedules: five }) : undefined);
    stub({ respond: crons });
    await scan(e);
    expect(await status(e, 'cron:*:cron-count')).toEqual({ 'cron:*:cron-count': 'open' });
    const scripts = fleet.scripts;
    fleet.scripts = [...scripts, { ...scripts[1], id: 'fresh', handlers: ['scheduled'] }];
    try {
      stub({ respond: (path, ...rest) => (path === '/accounts/acc1/workers/scripts/fresh/schedules' ? down() : crons!(path, ...rest)) });
      await scan(e, 1);
      expect(await status(e, 'cron:*:cron-count')).toEqual({ 'cron:*:cron-count': 'open' });
      await off(e, 'cron');
      await scan(e, 2);
      expect(await status(e, 'cron:*:cron-count')).toEqual({ 'cron:*:cron-count': 'resolved' });
    } finally {
      fleet.scripts = scripts;
    }
  });
});

describe('an outage of the Workers list', () => {
  it('keeps what is known about each Worker, and its findings', async () => {
    const e = await setup();
    stub();
    await scan(e);
    const before = await workerRow(e, 'api');
    const open = await status(e, 'exposure:');
    expect(open).toMatchObject({ 'exposure:api:previews-without-workers-dev': 'open', 'exposure:legacy:workers-dev-public': 'open' });
    stub({ respond: (path) => (path === '/accounts/acc1/workers/workers' ? down() : undefined) });
    await scan(e, 1);
    const { deployed_on, workers_dev, previews_enabled, logs_enabled, sampling_rate, logpush } = before!;
    expect(await workerRow(e, 'api')).toMatchObject({ deployed_on, workers_dev, previews_enabled, logs_enabled, sampling_rate, logpush });
    expect(await status(e, 'exposure:')).toEqual(open);
    expect(await status(e, 'zombies:draft')).toEqual({ 'zombies:draft:never-deployed': 'open' });
  });
});

describe('a Worker whose settings could not be read', () => {
  const failing = (name: string): FakeOptions['respond'] => (path) => (path === `/accounts/acc1/workers/scripts/${name}/settings` ? down() : undefined);

  it('does not pass for one without bindings: storage it may use is not offered for deletion', async () => {
    const e = await setup();
    stub({ respond: failing('api') });
    await scan(e);
    expect((await workerRow(e, 'api'))!.bindings).toBeNull();
    expect(await status(e, 'zombies:*:unbound')).toEqual({});
    expect((await buildResources(e.DB, 'acc1', defaultConfig(), NOW)).ready).toBe(false);
  });

  it('is read again within an hour or two, and then judged', async () => {
    const e = await setup();
    stub({ respond: failing('api') });
    await scan(e);
    stub();
    await scan(e, 2);
    expect((await workerRow(e, 'api'))!.bindings).toContain('ns-used');
    expect(await status(e, 'zombies:*:unbound')).toEqual({ 'zombies:*:unbound-kv-ns-unused': 'open' });
  });

  it('does not resolve unused storage found before the Worker existed', async () => {
    const e = await setup();
    stub();
    await scan(e);
    expect(await status(e, 'zombies:*:unbound')).toEqual({ 'zombies:*:unbound-kv-ns-unused': 'open' });
    const scripts = fleet.scripts;
    fleet.scripts = [...scripts, { ...scripts[1], id: 'fresh', handlers: ['fetch'] }];
    try {
      stub({ respond: failing('fresh') });
      await scan(e, 1);
    } finally {
      fleet.scripts = scripts;
    }
    expect(await status(e, 'zombies:*:unbound')).toEqual({ 'zombies:*:unbound-kv-ns-unused': 'open' });
  });

  const UNBOUND = 'zombies:*:unbound-kv-ns-unused';
  /** An account with unused storage reported, and since then a Worker nobody can read the settings of. */
  async function withUnreadable(fn: (e: Env, respond: FakeOptions['respond']) => Promise<void>) {
    const e = await setup();
    stub();
    await scan(e);
    const scripts = fleet.scripts;
    fleet.scripts = [...scripts, { ...scripts[1], id: 'fresh', handlers: ['fetch'] }];
    try {
      await fn(e, failing('fresh'));
    } finally {
      fleet.scripts = scripts;
    }
  }
  const configure = (e: Env, change: (c: ReturnType<typeof defaultConfig>) => void) => {
    const config = defaultConfig();
    change(config);
    return e.DB.prepare(`INSERT INTO settings (key, value) VALUES ('config', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(JSON.stringify(config)).run();
  };

  it('does not keep storage unused that another Worker is now known to bind', () => withUnreadable(async (e, respond) => {
    stub({ respond });
    await scan(e, 1);
    expect(await status(e, UNBOUND)).toEqual({ [UNBOUND]: 'open' });
    const binds: FakeOptions['respond'] = (path, ...rest) => (path === '/accounts/acc1/workers/scripts/legacy/settings'
      ? answer({ bindings: [{ type: 'kv_namespace', name: 'OLD', namespace_id: 'ns-unused' }] }) : respond!(path, ...rest));
    stub({ respond: binds });
    await scan(e, 8);
    expect((await workerRow(e, 'fresh'))!.bindings).toBeNull();
    expect(await status(e, UNBOUND)).toEqual({ [UNBOUND]: 'resolved' });
  }));

  it('does not keep it for good either', () => withUnreadable(async (e, respond) => {
    stub({ respond });
    for (const h of [1, 24, 48, 72]) await scan(e, h);
    expect(await status(e, UNBOUND)).toEqual({ [UNBOUND]: 'open' });
    await scan(e, 74);
    expect(await status(e, UNBOUND)).toEqual({ [UNBOUND]: 'resolved' });
    // And the time starts again from nothing once everything was read.
    expect((await getAccountState(e.DB, 'acc1')).incomplete_since).toContain('bindings');
    stub();
    await scan(e, 76);
    expect((await getAccountState(e.DB, 'acc1')).incomplete_since).toBe('{}');
    expect(await status(e, UNBOUND)).toEqual({ [UNBOUND]: 'open' });
  }));

  it('does not hold the findings of a check that is off', () => withUnreadable(async (e, respond) => {
    await configure(e, (c) => { c.modules.zombies = c.modules.deprecation = c.modules.drift = false; });
    stub({ respond });
    await scan(e, 1);
    expect(await status(e, UNBOUND)).toEqual({ [UNBOUND]: 'resolved' });
  }));

  it('is named on the Resources page, and apart from one that was not asked for yet', () => withUnreadable(async (e, respond) => {
    const page = async () => { const { ready, unreadWorkers } = await buildResources(e.DB, 'acc1', defaultConfig(), NOW); return { ready, unreadWorkers }; };
    expect(await page()).toEqual({ ready: true, unreadWorkers: [] });
    await e.DB.prepare(`INSERT INTO workers (account, name, first_seen, last_seen) VALUES ('acc1', 'waiting', ?1, ?1)`).bind(NOW.toISOString()).run();
    expect(await page()).toEqual({ ready: false, unreadWorkers: [] });
    stub({ respond });
    await scan(e, 1);
    expect(await page()).toEqual({ ready: false, unreadWorkers: ['fresh'] });
  }));

  it('is a matter of failure only: the bindings are read whichever checks are on', async () => {
    const e = await setup();
    await configure(e, (c) => { c.modules.zombies = c.modules.deprecation = c.modules.drift = false; });
    stub();
    await scan(e);
    expect((await buildResources(e.DB, 'acc1', defaultConfig(), NOW)).ready).toBe(true);
  });

  it('still gets its schedule when only its deployments failed', async () => {
    const e = await setup();
    stub({ respond: (path) => (path.endsWith('/cron-job/deployments') ? down() : undefined) });
    await scan(e);
    expect(await e.DB.prepare(`SELECT crons FROM schedules WHERE script = 'cron-job'`).first('crons')).toBe('["0 * * * *"]');
  });
});

describe('cron runs that could not be read', () => {
  const failing = (r: () => Response): FakeOptions['respond'] => (path, body) => (path === '/graphql' && body.includes('workersInvocationsScheduled') ? r() : undefined);

  it('leave the open cron findings alone', async () => {
    const e = await setup();
    stub();
    await scan(e);
    expect(await status(e, 'cron:')).toEqual({ 'cron:cron-job:missed-runs': 'open' });
    stub({ respond: failing(down) });
    await scan(e, 1);
    expect(await status(e, 'cron:')).toEqual({ 'cron:cron-job:missed-runs': 'open' });
  });

  it('are asked for again on the next scan after an outage, and a day later when refused', async () => {
    const e = await setup();
    stub({ respond: failing(down) });
    await scan(e);
    expect((await getAccountState(e.DB, 'acc1')).cron_dataset).not.toBe('unavailable');
    stub();
    await scan(e, 1);
    expect((await status(e, 'cron:'))['cron:cron-job:missed-runs']).toBe('open');
    stub({ respond: failing(() => refused('unknown field workersInvocationsScheduled')) });
    await scan(e, 2);
    expect((await getAccountState(e.DB, 'acc1')).cron_dataset).toBe('unavailable');
  });

  it('do not hold a finding open for good', async () => {
    const e = await setup();
    stub();
    await scan(e);
    stub({ respond: failing(down) });
    for (const h of [24, 48, 72, 96]) await scan(e, h);
    expect(await status(e, 'cron:')).toEqual({ 'cron:cron-job:missed-runs': 'resolved' });
  });

  it('keep their CPU time when there were too many to count, or after an outage', async () => {
    const e = await setup();
    stub({ cronRuns: Array.from({ length: 10_000 }, () => ({ scriptName: 'cron-job', status: 'success', datetime: '2026-11-09T07:00:01Z' })) });
    await scan(e);
    expect((await getAccountState(e.DB, 'acc1')).cron_cpu).not.toBe('unsupported');
    stub({ respond: failing(down) });
    await scan(e, 1);
    expect((await getAccountState(e.DB, 'acc1')).cron_cpu).not.toBe('unsupported');
  });

  it('once seen stay seen, also when a later answer leaves some out', async () => {
    const e = await setup();
    const runs = (h: number, ok: number, failed = 0) => Array.from({ length: ok + failed }, (_, i) => ({ scriptName: 'cron-job', datetime: `${hour(h).slice(0, 13)}:${String(i * 5).padStart(2, '0')}:00Z`, status: i < ok ? 'success' : 'scriptThrewException', cpuTimeUs: 1000 }));
    const stored = async () => (await e.DB.prepare(`SELECT hour, runs, failures FROM cron_runs WHERE script = 'cron-job' ORDER BY hour`).all<{ hour: string; runs: number; failures: number }>()).results.map((r) => [r.hour, r.runs, r.failures]);
    stub({ cronRuns: [...runs(-3, 11, 1), ...runs(-2, 11)] });
    await scan(e);
    stub({ cronRuns: [...runs(-3, 10), ...runs(-2, 12), ...runs(-1, 12)] });
    await scan(e, 0.5);
    expect(await stored()).toEqual([[hour(-3), 12, 1], [hour(-2), 12, 0], [hour(-1), 12, 0]]);
  });

  it('without CPU time are asked for it again a day later', async () => {
    const e = await setup();
    const asked: boolean[] = [];
    stub({ respond: (path, body) => {
      if (path !== '/graphql' || !body.includes('workersInvocationsScheduled')) return undefined;
      asked.push(body.includes('cpuTimeUs'));
      return body.includes('cpuTimeUs') ? refused('unknown field cpuTimeUs') : undefined;
    } });
    await scan(e);
    await scan(e, 1);
    await scan(e, 26);
    expect(asked).toEqual([true, false, false, true, false]);
  });
});

describe('storage operations that could not be read', () => {
  const kvOps = (body: string) => body.includes('kvOperationsAdaptiveGroups');
  const rows = [-3, -2, -1, 0, 1, 2, 3].map((h) => ({ namespaceId: 'ns-used', datetimeHour: hour(h), requests: 100 }));
  const stored = async (e: Env) => (await e.DB.prepare(`SELECT hour FROM resource_hourly WHERE resource = 'ns-used' ORDER BY hour`).all<{ hour: string }>()).results.map((r) => r.hour);
  /** Like the dataset: only the hours the request asked for. */
  const windowed = (fail = false): FakeOptions['respond'] => (path, body) => {
    if (path !== '/graphql' || !kvOps(body)) return undefined;
    if (fail) return down();
    const { query, variables } = JSON.parse(body) as { query: string; variables: Record<string, string> };
    const [, name] = query.match(/kvOperationsAdaptiveGroups\(limit: \d+, filter: \{ datetime_geq: \$(\w+)/)!;
    const alias = query.match(/(\w+): kvOperationsAdaptiveGroups/)?.[1] ?? 'kvOperationsAdaptiveGroups';
    const data = rows.filter((r) => Date.parse(r.datetimeHour) >= Date.parse(variables[name]) && r.datetimeHour < variables.until)
      .map((r) => ({ dimensions: { namespaceId: r.namespaceId, datetimeHour: r.datetimeHour, actionType: 'read' }, sum: { requests: r.requests } }));
    return new Response(JSON.stringify({ data: { viewer: { accounts: [{ [alias]: data }] } }, errors: null }));
  };

  it('leave no hole: the next scan reads the hours the outage took', async () => {
    const e = await setup();
    stub();
    await scan(e); // stores the inventory, so that the next scan knows there is KV
    stub({ respond: windowed() });
    await scan(e, 0.1);
    stub({ respond: windowed(true), hourly: [{ scriptName: 'api', datetimeHour: hour(1), requests: 5, errors: 0 }] });
    await scan(e, 1);
    expect((await getAccountState(e.DB, 'acc1')).ops_unavailable ?? '').toBe('');
    stub({ respond: windowed(true), hourly: [{ scriptName: 'api', datetimeHour: hour(2), requests: 5, errors: 0 }] });
    await scan(e, 2);
    const since = JSON.parse((await getAccountState(e.DB, 'acc1')).ops_since ?? '{}') as Record<string, string>;
    expect(since.kv, 'an outage shorter than the window the next read covers is no gap').toBeTruthy();
    stub({ respond: windowed() });
    await scan(e, 3);
    expect(await stored(e)).toEqual([-3, -2, -1, 0, 1, 2, 3].map(hour));
  });

  // Versions up to 1.1.6 stored since when operations are known, but not how far each kind was read.
  const upgraded = async (sinceKv: string) => {
    const e = await setup();
    stub();
    await scan(e);
    stub({ respond: windowed() });
    await scan(e, 1);
    await e.DB.prepare(`DELETE FROM account_state WHERE key = 'ops_next'`).run();
    await setAccountState(e.DB, 'acc1', { ops_since: JSON.stringify({ kv: sinceKv }) }).run();
    return e;
  };
  const sinceKv = async (e: Env) => (JSON.parse((await getAccountState(e.DB, 'acc1')).ops_since ?? '{}') as Record<string, string>).kv;

  it('keep what an older version knew: the first scan after an update is no gap', async () => {
    const known = at(-40 * 24).toISOString();
    const e = await upgraded(known);
    await scan(e, 7);
    expect(await sinceKv(e)).toBe(known);
    await scan(e, 13);
    expect(await sinceKv(e)).toBe(known);
  });

  it('start again after an update when the last scan is more than two days old', async () => {
    const known = at(-40 * 24).toISOString();
    const e = await upgraded(known);
    await scan(e, 1 + 72);
    expect(await sinceKv(e)).not.toBe(known);
  });

  it('do not count the time the usage checks are off, also right after an update', async () => {
    const e = await upgraded(at(-40 * 24).toISOString());
    const config = defaultConfig();
    config.modules.usage = false;
    await e.DB.prepare(`INSERT INTO settings (key, value) VALUES ('config', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(JSON.stringify(config)).run();
    for (const h of [25, 49, 73, 97]) await scan(e, h);
    expect(await sinceKv(e)).toBeUndefined();
  });

  it('reach back two days the first time a kind is read', async () => {
    const e = await setup();
    stub({ hourly: [{ scriptName: 'api', datetimeHour: hour(0), requests: 5, errors: 0 }] });
    await scan(e);
    stub({ respond: windowed() });
    await scan(e, 1);
    expect(await stored(e)).toContain(hour(-3));
  });
});

describe('storage sizes that could not be read', () => {
  it('keep the last known size of that kind', async () => {
    const e = await setup();
    const sizes = { kvSizes: [{ namespaceId: 'ns-used', bytes: 5000, keys: 5 }] };
    stub(sizes);
    await scan(e);
    const kv = () => e.DB.prepare(`SELECT bytes FROM storage_sizes WHERE kind = 'kv' AND id = 'ns-used'`).first('bytes');
    expect(await kv()).toBe(5000);
    stub({ ...sizes, respond: (path, body) => (path === '/graphql' && body.includes('kvStorageAdaptiveGroups') ? down() : undefined) });
    await scan(e, 26);
    expect(await kv()).toBe(5000);
  });
});

describe('CPU totals', () => {
  const quiet = [{ scriptName: 'api', datetimeHour: hour(0), requests: 10, errors: 0, cpuTimeUs: 7000 }];
  const withoutCpu: FakeOptions['respond'] = (path, body) => (path === '/graphql' && body.includes('workersInvocationsAdaptive') && body.includes('cpuTimeUs') ? refused('unknown field cpuTimeUs') : undefined);
  const cpu = (e: Env) => e.DB.prepare(`SELECT cpu_time_us FROM metrics_hourly WHERE script = 'api' AND hour = ?1`).bind(hour(0)).first('cpu_time_us');

  it('are asked for again a day after the account refused them', async () => {
    const e = await setup();
    stub({ hourly: quiet, respond: withoutCpu });
    await scan(e);
    expect((await getAccountState(e.DB, 'acc1')).cpu_sum).toBe('unsupported');
    stub({ hourly: [{ ...quiet[0], datetimeHour: hour(26) }] });
    await scan(e, 26);
    expect((await getAccountState(e.DB, 'acc1')).cpu_sum).not.toBe('unsupported');
    expect(await e.DB.prepare(`SELECT cpu_time_us FROM metrics_hourly WHERE hour = ?1`).bind(hour(26)).first('cpu_time_us')).toBe(7000);
  });

  it('already stored are not set to zero by a read without them', async () => {
    const e = await setup();
    stub({ hourly: quiet });
    await scan(e);
    expect(await cpu(e)).toBe(7000);
    stub({ hourly: quiet, respond: withoutCpu });
    await scan(e, 1);
    expect(await cpu(e)).toBe(7000);
    expect(await e.DB.prepare(`SELECT value FROM quota_hourly WHERE metric = 'workers.cpuMs' AND hour = ?1`).bind(hour(0)).first('value')).toBe(7);
  });
});

describe('a deploy', () => {
  it('has the new schedule read on the next scan, not up to 6 hours later', async () => {
    const e = await setup();
    stub();
    await scan(e);
    const job = fleet.workers.find((w) => w.name === 'cron-job')!;
    const before = job.deployed_on;
    job.deployed_on = at(0.5).toISOString();
    try {
      stub({ respond: (path) => (path.endsWith('/cron-job/schedules') ? answer({ schedules: [{ cron: '0 3 * * *' }] }) : undefined) });
      await scan(e, 1);
    } finally {
      job.deployed_on = before;
    }
    expect(await e.DB.prepare(`SELECT crons FROM schedules WHERE script = 'cron-job'`).first('crons')).toBe('["0 3 * * *"]');
  });
});

describe('the hours a scan reads', () => {
  const windows = (calls: string[]): FakeOptions['respond'] => (path, body) => {
    if (path === '/graphql' && body.includes('workersInvocationsAdaptive')) calls.push(JSON.parse(body).variables.since);
    return undefined;
  };

  it('start on the hour after a long gap too, so no stored hour is replaced by part of it', async () => {
    const e = await setup();
    await setAccountState(e.DB, 'acc1', { metrics_hour: hour(-72) }).run();
    const calls: string[] = [];
    stub({ respond: windows(calls) });
    await scan(e);
    expect(calls[0].slice(13)).toBe(':00:00.000Z');
  });

  it('include the last complete hour once more, for rows Cloudflare added late', async () => {
    const e = await setup();
    stub({ hourly: [{ scriptName: 'api', datetimeHour: hour(-1), requests: 10, errors: 0 }, { scriptName: 'api', datetimeHour: hour(0), requests: 1, errors: 0 }] });
    await scan(e);
    const calls: string[] = [];
    stub({ respond: windows(calls) });
    await scan(e, 1);
    expect(new Date(calls[0]).toISOString()).toBe(at(-1).toISOString().slice(0, 13) + ':00:00.000Z');
  });
});
