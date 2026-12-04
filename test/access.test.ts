// Cloudflare Access: applications for hostnames, for one Worker, for its previews and for all
// Workers, and what each of them does to the exposure findings.
// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../src/shared/config';
import { CfClient, opensToEveryone, type AccessApp, type AccessTargets } from '../src/worker/cf';
import type { WorkerMeta } from '../src/worker/checks';
import { getAccountState, setAccountState, setSettings, upsertAccount } from '../src/worker/db';
import type { Env } from '../src/worker/env';
import { accessCoverage, exposureFindings, type InventoryFacts } from '../src/worker/hygiene';
import { runScan } from '../src/worker/scan';
import { createD1 } from './d1';
import { fakeFetch, fleet, NOW, type FakeOptions } from './fixtures';

afterEach(() => vi.unstubAllGlobals());

const worker = (name: string, over: Partial<WorkerMeta> = {}): WorkerMeta => ({
  name, groups: [], handlers: ['fetch'], hasModules: true, compatibilityDate: '2026-10-01', compatibilityFlags: [], usageModel: null,
  bindings: [], workersDev: true, previewsEnabled: true, logsEnabled: null, samplingRate: null, logpush: null,
  deployedOn: '2026-10-01T00:00:00Z', listed: true, deployments: [], ...over,
});
const inv = (access: Partial<AccessApp>[] | null, over: Partial<InventoryFacts> = {}): InventoryFacts => ({
  bindingsComplete: true, refreshed: true, storage: [], routes: [], domains: [], access, workersSubdomain: 'me', trackingDays: 60, retentionDays: 30, ...over,
});
const codes = (access: Partial<AccessApp>[] | null, w = worker('admin'), over: Partial<InventoryFacts> = {}, check = true) =>
  exposureFindings([w], inv(access, over), check).map((f) => f.code).sort();
const open = (t: Partial<AccessTargets>): AccessTargets => ({ domains: [], workers: [], previewWorkers: [], allWorkers: false, allPreviews: false, ...t });
const PUBLIC = ['not-behind-access', 'preview-urls', 'workers-dev-public'];

describe('exposure findings and Access', () => {
  it('raises everything without Access, and when the applications could not be read', () => {
    expect(codes([])).toEqual(PUBLIC);
    // Not readable: the coverage check says nothing, the others still report what is public.
    expect(codes(null)).toEqual(['preview-urls', 'workers-dev-public']);
  });

  it('counts an application for the Worker, with every address and preview it has', () => {
    expect(codes([{ workers: ['admin'] }])).toEqual([]);
    expect(codes([{ workers: ['other'] }])).toEqual(PUBLIC);
    const routed = { routes: [{ id: 'r', pattern: 'admin.example.com/*', script: 'admin' }] };
    // workers.dev still skips WAF rules, so that one stays, without saying that it skips Access.
    const f = exposureFindings([worker('admin')], inv([{ workers: ['admin'] }], routed), true);
    expect(f.map((x) => x.code)).toEqual(['workers-dev-duplicate']);
    expect(f[0].action).toContain('Access covers this address too');
    expect(exposureFindings([worker('admin')], inv([], routed), false).find((x) => x.code === 'workers-dev-duplicate')!.action).toContain('WAF and Access');
  });

  it('counts an application for previews only as covering previews only', () => {
    expect(codes([{ previewWorkers: ['admin'] }])).toEqual(['not-behind-access', 'workers-dev-public']);
    expect(codes([{ allPreviews: true }])).toEqual(['not-behind-access', 'workers-dev-public']);
    expect(codes([{ allPreviews: true }], worker('admin', { workersDev: false }))).toEqual([]);
    expect(codes([], worker('admin', { workersDev: false }))).toEqual(['previews-without-workers-dev']);
  });

  it('counts an application for all Workers, and one that exempts a Worker from it', () => {
    expect(codes([{ allWorkers: true }])).toEqual([]);
    expect(codes([{ allWorkers: true }, { open: open({ workers: ['admin'] }) }])).toEqual(PUBLIC);
    expect(codes([{ allWorkers: true }, { open: open({ previewWorkers: ['admin'] }) }])).toEqual(['preview-urls']);
    expect(codes([{ allWorkers: true }, { open: open({ workers: ['other'] }) }])).toEqual([]);
  });

  it('still counts hostnames, and lets an open hostname win over the Worker', () => {
    expect(codes([{ domains: ['admin.me.workers.dev'] }])).toEqual(['preview-urls']);
    expect(codes([{ open: open({ domains: ['admin.me.workers.dev'] }) }])).toEqual(PUBLIC);
    expect(codes([{ workers: ['admin'] }, { open: open({ domains: ['admin.me.workers.dev'] }) }])).toEqual(['not-behind-access', 'workers-dev-public']);
    const c = accessCoverage([{ workers: ['admin'] }, { open: open({ domains: ['admin.example.com'] }) }]);
    expect(c.entry('admin', 'admin.example.com/*')).toBe(false);
    expect(c.entry('admin', 'other.example.com/*')).toBe(true);
  });
});

describe('the closest hostname decides', () => {
  const entry = (apps: Partial<AccessApp>[], host: string) => accessCoverage(apps, 'me').entry('w', host);
  it('lets an open hostname win over a wildcard, and a protected one over an open wildcard', () => {
    const wild = { domains: ['*.example.com'] };
    expect(entry([wild, { open: open({ domains: ['blog.example.com'] }) }], 'blog.example.com')).toBe(false);
    expect(entry([wild, { open: open({ domains: ['blog.example.com'] }) }], 'admin.example.com')).toBe(true);
    expect(entry([{ domains: ['admin.example.com'] }, { open: open({ domains: ['*.example.com'] }) }], 'admin.example.com')).toBe(true);
    expect(entry([wild, { open: open({ domains: ['*.example.com'] }) }], 'blog.example.com')).toBe(false);
    // Open for one path only: the rest is still protected.
    expect(entry([wild, { open: open({ domains: ['blog.example.com/hook'] }) }], 'blog.example.com')).toBe(true);
  });

  it('counts one wildcard for one level, as Cloudflare does', () => {
    const wild = [{ domains: ['*.example.com'] }];
    expect(entry(wild, 'a.example.com')).toBe(true);
    expect(entry(wild, 'a.b.example.com')).toBe(false);
    expect(entry([{ domains: ['dev-*.example.com'] }], 'dev-1.example.com')).toBe(true);
    expect(entry([{ domains: ['dev-*.example.com'] }], 'live.example.com')).toBe(false);
  });

  it('counts a hostname application that covers every preview address', () => {
    const previews = (domains: string[], name = 'admin', more: Partial<AccessApp>[] = []) => accessCoverage([{ domains }, ...more], 'me').previews(name);
    expect(previews(['*.me.workers.dev'])).toBe(true);
    expect(previews(['*-admin.me.workers.dev'])).toBe(true);
    expect(previews(['*-admin.me.workers.dev'], 'other')).toBe(false);
    expect(previews(['admin.me.workers.dev'])).toBe(false);
    expect(previews(['*.other.workers.dev'])).toBe(false);
    expect(previews(['*.me.workers.dev'], 'admin', [{ open: open({ domains: ['*-admin.me.workers.dev'] }) }])).toBe(false);
  });
});

describe('one open name inside a protected wildcard', () => {
  const gate = { domains: ['*.me.workers.dev', '*.example.com'] };
  const leak = (host: string) => [gate, { open: open({ domains: [host] }) }];
  const found = (host: string, names = ['admin'], over: Partial<InventoryFacts> = {}) => codes(leak(host), worker('admin', { workersDev: false }), { workerNames: new Set(names), ...over });
  it('leaves the previews of that Worker public', () => {
    expect(found('staging-admin.me.workers.dev')).toEqual(['previews-without-workers-dev']);
    expect(found('staging-*.me.workers.dev')).toEqual([]);
    expect(found('v1-admin.me.workers.dev/hook')).toEqual([]);
  });

  it('is not held against a Worker when another one answers there', () => {
    expect(found('staging-admin.me.workers.dev', ['admin', 'staging-admin'])).toEqual([]);
    expect(found('*-staging-admin.me.workers.dev', ['admin', 'staging-admin'])).toEqual([]);
  });

  it('leaves a wildcard route partly open, unless that name is routed elsewhere', () => {
    const routes = [{ id: 'r', pattern: '*.example.com/*', script: 'admin' }];
    expect(found('blog.example.com', ['admin'], { routes })).toEqual(['not-behind-access']);
    expect(found('blog.example.com', ['admin', 'blog'], { routes: [...routes, { id: 's', pattern: 'blog.example.com/*', script: 'blog' }] })).toEqual([]);
  });
});

describe('what an Access application protects and what it leaves open', () => {
  const anyone = { everyone: {} };
  it('is open when a Bypass or Service Auth policy lets everyone in, whatever else it has', () => {
    const allow = { decision: 'allow', include: [{ email: { email: 'a@example.com' } }] };
    expect(opensToEveryone([allow])).toBe(false);
    expect(opensToEveryone([{ decision: 'allow', include: [anyone] }])).toBe(false);
    expect(opensToEveryone([allow, { decision: 'bypass', include: [anyone] }])).toBe(true);
    expect(opensToEveryone([allow, { decision: 'bypass', include: [{ ip: { ip: '0.0.0.0/0' } }] }])).toBe(true);
    expect(opensToEveryone([allow, { decision: 'non_identity', include: [anyone] }])).toBe(true);
    // Only for some: the application still protects everyone else.
    expect(opensToEveryone([allow, { decision: 'bypass', include: [{ ip: { ip: '192.0.2.0/24' } }] }])).toBe(false);
    expect(opensToEveryone([allow, { decision: 'bypass', include: [anyone], require: [{ ip: { ip: '192.0.2.0/24' } }] }])).toBe(false);
    expect(opensToEveryone([allow, { decision: 'non_identity', include: [{ any_valid_service_token: {} }] }])).toBe(false);
    // In doubt it is open: a bypass without its rules.
    expect(opensToEveryone([allow, { decision: 'bypass' }])).toBe(true);
    // Nor are the rules of a group in the answer, and one of them can be Everyone.
    expect(opensToEveryone([allow, { decision: 'bypass', include: [{ group: { id: 'g1' } }] }])).toBe(true);
    expect(opensToEveryone([{ decision: 'allow', include: [{ group: { id: 'g1' } }] }])).toBe(false);
    // Nobody but the office: everyone else is denied, also without an Allow policy.
    expect(opensToEveryone([{ decision: 'bypass', include: [{ ip: { ip: '192.0.2.0/24' } }] }])).toBe(false);
    expect(opensToEveryone(undefined)).toBe(false);
    expect(opensToEveryone([])).toBe(false);
  });

  const read = async (apps: unknown[]) => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ success: true, result: apps })));
    return (await new CfClient('t', 'acc1').accessApps(new Map([['id-a', 'a'], ['id-b', 'b']]))).map((i) => i.extra as unknown as AccessApp);
  };
  const toAll = [{ path_pattern: '/*', behavior: 'public' }];

  it('does not take a cut-off list for a complete one', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ success: true, result: [], result_info: { total_pages: 6 } })));
    await expect(new CfClient('t', 'acc1').accessApps()).rejects.toThrow('6 pages');
  });

  it('asks for as many as an account may have at once, and for the next page only when there is one', async () => {
    const asked: string[] = [];
    const app = (id: string) => ({ id, name: id, type: 'self_hosted', domain: `${id}.example.com` });
    const answer = (pages: number) => vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      asked.push(url.search);
      return new Response(JSON.stringify({ success: true, result: [app(`p${url.searchParams.get('page') ?? 1}`)], result_info: { total_pages: pages } }));
    });
    answer(1);
    expect((await new CfClient('t', 'acc1').accessApps()).map((i) => i.name)).toEqual(['p1']);
    answer(2);
    expect((await new CfClient('t', 'acc1').accessApps()).map((i) => i.name)).toEqual(['p1', 'p2']);
    expect(asked).toEqual(['?per_page=500', '?per_page=500', '?per_page=500&page=2']);
  });

  it('judges each destination on its own', async () => {
    const [app] = await read([{ id: '1', name: 'x', type: 'self_hosted', domain: 'open.example.com', self_hosted_domains: ['open.example.com', 'shut.example.com'], policies: [{ decision: 'allow' }], destinations: [
      { type: 'worker', worker_id: 'id-a', overrides: toAll },
      { type: 'worker', worker_id: 'id-b', overrides: [{ path_pattern: '/health', behavior: 'public' }] },
      { type: 'public', uri: 'open.example.com', overrides: toAll },
      { type: 'public', uri: 'shut.example.com' },
    ] }]);
    expect([app.workers, app.domains]).toEqual([['b'], ['shut.example.com']]);
    expect([app.open.workers, app.open.domains]).toEqual([['a'], ['open.example.com']]);
    expect(codes([app], worker('a'))).toEqual(PUBLIC);
    expect(codes([app], worker('b'))).toEqual([]);
  });

  it('keeps a critical finding open when a forgotten bypass opens the application', async () => {
    const [app] = await read([{ id: '1', name: 'x', type: 'self_hosted', destinations: [{ type: 'worker', worker_id: 'id-a' }], policies: [{ decision: 'allow', include: [] }, { decision: 'bypass', include: [{ everyone: {} }] }] }]);
    expect(codes([app], worker('a', { workersDev: false }))).toEqual(['previews-without-workers-dev']);
  });
});

describe('Access applications in a scan', () => {
  const setup = async (opts: FakeOptions, check = false, state: Record<string, string> = {}) => {
    const fake = fakeFetch(opts);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      // The Workers list with the immutable ids that destinations name.
      if (String(input instanceof Request ? input.url : input).includes('/workers/workers?')) {
        return new Response(JSON.stringify({ success: true, errors: [], result: fleet.workers.map((w) => ({ ...w, id: `id-${w.name}` })) }));
      }
      return fake.fn(input, init);
    });
    const e: Env = { DB: createD1(), ASSETS: {} as Fetcher, CF_API_TOKEN: 't', ADMIN_PASSPHRASE: 'correct horse battery' };
    await upsertAccount(e.DB, { id: 'acc1' }, NOW).run();
    const config = defaultConfig();
    config.modules.access = check;
    await setSettings(e.DB, { config: JSON.stringify(config) }).run();
    await setAccountState(e.DB, 'acc1', state).run();
    const r = await runScan(e, NOW, { account: 'acc1' });
    const open = async () => (await e.DB.prepare(`SELECT script || ':' || code AS c FROM findings WHERE module = 'exposure' AND status = 'open' ORDER BY 1`).all<{ c: string }>()).results.map((x) => x.c);
    return { e, r, open };
  };

  it('resolves Worker ids, with the coverage check off', async () => {
    const before = await setup({});
    expect(await before.open()).toContain('api:previews-without-workers-dev');
    expect(before.r.warnings.join(' ')).not.toContain('Access');
    const after = await setup({ accessApps: [
      { id: 'a1', name: 'API', type: 'self_hosted', destinations: [{ type: 'worker', worker_id: 'id-api' }], policies: [{ decision: 'allow' }] },
      { id: 'a2', name: 'Gone', type: 'self_hosted', destinations: [{ type: 'worker', worker_id: 'id-unknown' }] },
      { id: 'a3', name: 'Open', type: 'self_hosted', destinations: [{ type: 'worker', worker_id: 'id-legacy' }], policies: [{ decision: 'bypass' }] },
    ] });
    const open = await after.open();
    expect(open.filter((c) => c.startsWith('api:'))).toEqual([]);
    expect(open).toContain('legacy:workers-dev-public');
    expect(open.some((c) => c.endsWith('not-behind-access'))).toBe(false);
    expect((await getAccountState(after.e.DB, 'acc1')).access_listed_at).toBe(NOW.toISOString());
  });

  it('says that the permission is missing only when the coverage check is on', async () => {
    expect((await setup({}, true)).r.warnings.join(' ')).toContain('Access applications unavailable');
  });

  it('stops trusting a list it could not read again for days', async () => {
    const listed = (days: number) => ({ access_listed_at: new Date(NOW.getTime() - days * 86_400_000).toISOString(), inventory_at: NOW.toISOString() });
    const stale = async (days: number) => {
      const s = await setup({}, false, listed(days));
      await s.e.DB.prepare(`INSERT INTO resources (account, kind, id, name, script, extra) VALUES ('acc1', 'access', 'a1', 'All', NULL, '{"allWorkers":true}')`).run();
      await runScan(s.e, new Date(NOW.getTime() + 3_600_000), { account: 'acc1' });
      return s.open();
    };
    expect(await stale(1)).toEqual([]);
    expect(await stale(5)).toContain('api:previews-without-workers-dev');
  });

  it('does not close a coverage finding because the list can no longer be read', async () => {
    const at = new Date(NOW.getTime() - 5 * 86_400_000).toISOString();
    const s = await setup({}, true, { access_listed_at: at, inventory_at: NOW.toISOString(), workers_subdomain: 'me' });
    expect(await s.open()).toContain('legacy:not-behind-access');
  });

  it('still reads the rows an older version stored', async () => {
    const s = await setup({}, true, { access_listed_at: NOW.toISOString(), inventory_at: NOW.toISOString(), workers_subdomain: 'me' });
    await s.e.DB.prepare(`INSERT INTO resources (account, kind, id, name, script, extra) VALUES ('acc1', 'access', 'a1', 'Old', NULL, '{"domains":["legacy.me.workers.dev"]}')`).run();
    await runScan(s.e, new Date(NOW.getTime() + 3_600_000), { account: 'acc1' });
    expect((await s.open()).filter((c) => c.startsWith('legacy:'))).toEqual([]);
  });
});
