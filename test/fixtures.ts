// Recorded-style Cloudflare API responses for a small fleet, served by a fake fetch.
// Shapes follow the public API docs; they are not captured from a live account.
// SPDX-License-Identifier: AGPL-3.0-only
import { VERSION } from '../src/worker/version';

export const NOW = new Date('2026-11-09T12:20:00Z');
/** A release one minor version ahead of the running one, for the update notice. */
export const NEXT_RELEASE = `v${VERSION.split('.')[0]}.${Number(VERSION.split('.')[1]) + 1}.0`;
const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result, errors: [] }), { headers: { 'Content-Type': 'application/json' } });
const gql = (data: unknown) => new Response(JSON.stringify({ data, errors: null }), { headers: { 'Content-Type': 'application/json' } });

/**
 * Fleet:
 * - api: modules, recent compat date, fetch; previews ON, workers.dev OFF (critical exposure);
 *   binds KV ns-used and a service binding to a Worker that no longer exists; route on example.com.
 * - cron-job: scheduled every hour, misses the last 3 runs.
 * - legacy: Service Worker syntax, compat date 2023, Workers Sites binding, workers.dev ON.
 * - draft: created but never deployed.
 */
export const fleet = {
  workers: [
    { name: 'api', deployed_on: '2026-11-01T10:00:00Z', subdomain: { enabled: false, previews_enabled: true }, observability: { enabled: true, head_sampling_rate: 1 }, tags: ['client-a'] },
    { name: 'cron-job', deployed_on: '2026-10-01T10:00:00Z', subdomain: { enabled: false, previews_enabled: false } },
    { name: 'legacy', deployed_on: '2023-05-01T10:00:00Z', subdomain: { enabled: true, previews_enabled: false } },
    { name: 'draft', deployed_on: null, subdomain: { enabled: false, previews_enabled: false } },
  ],
  scripts: [
    { id: 'api', has_modules: true, compatibility_date: '2026-09-01', handlers: ['fetch'], usage_model: 'standard' },
    { id: 'cron-job', has_modules: true, compatibility_date: '2026-09-01', handlers: ['scheduled'], usage_model: 'standard' },
    { id: 'legacy', has_modules: false, compatibility_date: '2023-01-01', handlers: ['fetch'], usage_model: 'bundled' },
    { id: 'draft', has_modules: true, compatibility_date: '2026-09-01', handlers: ['fetch'] },
  ],
  settings: {
    api: { bindings: [{ type: 'kv_namespace', name: 'CACHE', namespace_id: 'ns-used' }, { type: 'service', name: 'AUTH', service: 'deleted-worker' }], compatibility_flags: ['nodejs_compat', 'nodejs_compat_v2'] },
    'cron-job': { bindings: [] },
    legacy: { bindings: [{ type: 'kv_namespace', name: '__STATIC_CONTENT', namespace_id: 'ns-sites' }] },
    draft: { bindings: [] },
  } as Record<string, unknown>,
  deployments: {
    api: { deployments: [{ id: 'dep-api-1', created_on: '2026-11-09T10:40:00Z', source: 'wrangler', author_email: 'dev@example.com', annotations: { 'workers/message': 'Fix login' } }] },
  } as Record<string, unknown>,
};

/** cron-job ran every hour from 2026-11-08 11:00 to 2026-11-09 07:00 UTC, then missed 08:00, 09:00 and 10:00. */
export const CRON_JOB_RUNS = Array.from({ length: 21 }, (_, i) => ({
  scriptName: 'cron-job',
  status: 'success',
  datetime: new Date(Date.UTC(2026, 10, 8, 11 + i, 0, 1)).toISOString(),
}));

export interface FakeOptions {
  /** Hourly invocation rows to return from workersInvocationsAdaptive. */
  hourly?: { scriptName: string; datetimeHour: string; requests: number; errors: number; subrequests?: number; cpuTimeUs?: number }[];
  /** Raw scheduled invocations. Default: CRON_JOB_RUNS. */
  cronRuns?: { scriptName: string; status: string; datetime: string }[];
  /** Fail the scheduled-invocations query. */
  cronError?: boolean;
  /** Queues list response. Default: none. */
  queues?: unknown[];
  /** Reject the cpuTimeUs field like an older schema would. */
  rejectCpuSum?: boolean;
  tokenPolicies?: { name: string }[] | null;
  /** Extra accounts the token can see, each with its own fleet. acc1 always uses `fleet`. */
  fleets?: Record<string, { workers: unknown[]; scripts: unknown[] } | 'fail'>;
  /** Packages check: GitHub contents path ("owner/repo/path") -> lockfile text, or an HTTP status. */
  lockfiles?: Record<string, string | number>;
  /** Packages check: npm package -> latest version, or an HTTP status. */
  npm?: Record<string, string | number>;
  /** Packages OSV check: "name@version" -> vuln IDs, and vuln ID -> details. */
  osv?: {
    batch?: Record<string, string[]>;
    vulns?: Record<string, { severity?: string; summary?: string; fixed?: Record<string, string>; /** Package -> one [introduced, fixed] pair per release line. */ ranges?: Record<string, [string, string?][]> }>;
    status?: number;
  };
  /** KV operations per namespace and hour (kvOperationsAdaptiveGroups). Default: the dataset is unavailable. */
  kvOps?: { namespaceId: string; datetimeHour: string; requests: number; actionType?: string }[];
  /** Reject the CPU p50 and wall-time quantiles like an older schema would. */
  rejectQuantiles?: boolean;
  /** Limit outcomes per Worker, hour and status (the status_in query). Default: none. */
  exceeded?: { scriptName: string; datetimeHour: string; status: string; requests: number }[];
  /** KV storage per namespace (kvStorageAdaptiveGroups). Default: the dataset is unavailable. */
  kvSizes?: { namespaceId: string; bytes: number; keys: number }[];
  /** Durable Object usage per hour (durableObjectsPeriodicGroups), or what the account refuses. Default: refused. */
  doUsage?: { rows: { datetimeHour: string; duration: number; rowsRead?: number; rowsWritten?: number }[]; rejectRows?: boolean; maxDays?: number; /** Answer with this HTTP status instead. */ down?: number; /** The same, only for windows of more than 3 days. */ longDown?: number };
  /** Access applications. Default: the token may not read them. */
  accessApps?: unknown[];
  /** Answers one request in place of the fixture (an outage, a page of a list). Undefined: the fixture answers. */
  respond?: (path: string, body: string, params: URLSearchParams, headers: Headers) => Response | undefined;
}

/** What Cloudflare's API answers during an outage, and for something the account does not have. */
export const down = () => new Response(JSON.stringify({ success: false, errors: [{ message: 'Internal server error' }] }), { status: 500 });
export const refused = (message: string) => new Response(JSON.stringify({ success: false, data: null, errors: [{ message }] }), { status: 200 });
/** One API answer, with `info` as its result_info. */
export const answer = (result: unknown, info?: unknown) => new Response(JSON.stringify({ success: true, result, errors: [], ...(info ? { result_info: info } : {}) }));

export function fakeFetch(opts: FakeOptions = {}) {
  const calls: string[] = [];
  /** "host Authorization" per request that carried an Authorization header. */
  const auth: string[] = [];
  const fn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const path = url.pathname.replace('/client/v4', '');
    calls.push(`${init?.method ?? 'GET'} ${url.hostname}${path}`);
    const authz = new Headers(init?.headers).get('Authorization');
    if (authz) auth.push(`${url.hostname} ${authz}`);
    const instead = opts.respond?.(path, String(init?.body ?? ''), url.searchParams, new Headers(init?.headers));
    if (instead) return instead;
    const contents = url.hostname === 'api.github.com' ? path.match(/^\/repos\/([^/]+)\/([^/]+)\/contents\/(.+)$/) : null;
    if (contents) {
      const v = opts.lockfiles?.[decodeURIComponent(`${contents[1]}/${contents[2]}/${contents[3]}`)] ?? 404;
      return typeof v === 'number' ? new Response('{}', { status: v }) : new Response(v);
    }
    if (url.hostname === 'registry.npmjs.org') {
      const name = decodeURIComponent(path.slice(1).replace(/\/latest$/, ''));
      const v = opts.npm?.[name] ?? 404;
      return typeof v === 'number' ? new Response('{}', { status: v }) : new Response(JSON.stringify({ name, version: v }));
    }
    if (url.hostname === 'api.osv.dev') {
      if (opts.osv?.status) return new Response('{}', { status: opts.osv.status });
      if (path === '/v1/querybatch') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { queries?: { package?: { name?: string }; version?: string }[] };
        const results = (body.queries ?? []).map((q) => {
          const ids = opts.osv?.batch?.[`${q.package?.name}@${q.version}`] ?? [];
          return { vulns: ids.map((id) => ({ id })) };
        });
        return new Response(JSON.stringify({ results }), { headers: { 'Content-Type': 'application/json' } });
      }
      const vm = path.match(/^\/v1\/vulns\/(.+)$/);
      if (vm) {
        const id = decodeURIComponent(vm[1]);
        const v = opts.osv?.vulns?.[id];
        if (!v) return new Response('{}', { status: 404 });
        return new Response(JSON.stringify({
          id,
          summary: v.summary,
          database_specific: v.severity ? { severity: v.severity } : undefined,
          affected: [
            ...Object.entries(v.fixed ?? {}).map(([pkg, fixed]) => ({ package: { ecosystem: 'npm', name: pkg }, ranges: [{ events: [{ fixed }] }] })),
            // As on OSV.dev: one entry per release line, and not in the order of the versions.
            ...Object.entries(v.ranges ?? {}).flatMap(([pkg, lines]) => lines.map(([introduced, fixed]) => ({
              package: { ecosystem: 'npm', name: pkg }, ranges: [{ type: 'SEMVER', events: [{ introduced }, ...(fixed ? [{ fixed }] : [])] }],
            }))),
          ],
        }), { headers: { 'Content-Type': 'application/json' } });
      }
    }
    if (url.hostname === 'api.github.com') return new Response(JSON.stringify({ tag_name: NEXT_RELEASE, html_url: `https://github.com/x/releases/${NEXT_RELEASE}` }));
    if (url.hostname === 'hooks.slack.com') return new Response('ok');
    if (path === '/graphql') {
      const q = JSON.parse(String(init?.body)).query as string;
      // One dataset per query: answer it. Several aliased datasets: answer each, all or nothing.
      if (q.includes('durableObjectsPeriodicGroups') && opts.doUsage) {
        const { since, until } = JSON.parse(String(init?.body)).variables as { since: string; until: string };
        const days = (Date.parse(until) - Date.parse(since)) / 86_400_000;
        const refuse = (message: string) => new Response(JSON.stringify({ data: null, errors: [{ message }] }));
        const down = opts.doUsage.down ?? (days > 3 ? opts.doUsage.longDown : undefined);
        if (down) return new Response('<html>', { status: down });
        if (opts.doUsage.rejectRows && q.includes('rowsRead')) return refuse('unknown field rowsRead');
        if (opts.doUsage.maxDays && days > opts.doUsage.maxDays) return refuse('query time range is too large');
        const inWindow = opts.doUsage.rows.filter((r) => r.datetimeHour >= since.slice(0, 13) && r.datetimeHour < until);
        return gql({ viewer: { accounts: [{ durableObjectsPeriodicGroups: inWindow.map(({ datetimeHour, duration, ...rows }) => ({ dimensions: { datetimeHour }, sum: { duration, ...(q.includes('rowsRead') ? rows : {}) } })) }] } });
      }
      const aliases = [...q.matchAll(/(\w+): (\w+)\(limit/g)];
      if (!aliases.length) {
        const r = answerDataset(q, opts);
        return 'error' in r ? new Response(JSON.stringify({ data: null, errors: [{ message: r.error }] })) : gql({ viewer: { accounts: [{ [r.dataset]: r.rows }] } });
      }
      graphqlAliases.push(aliases.map((m) => m[2]));
      const acc: Record<string, unknown[]> = {};
      for (let i = 0; i < aliases.length; i++) {
        const block = q.slice(aliases[i].index, aliases[i + 1]?.index ?? q.length).replace(`${aliases[i][1]}: `, '');
        const r = answerDataset(block, opts);
        if ('error' in r) return new Response(JSON.stringify({ data: null, errors: [{ message: r.error }] }));
        acc[aliases[i][1]] = r.rows;
      }
      return gql({ viewer: { accounts: [acc] } });
    }
    // Which account this call is for: acc1 is the default fleet, others come from opts.fleets.
    const acct = path.match(/^\/accounts\/([^/]+)\//)?.[1] ?? 'acc1';
    const other = acct !== 'acc1' ? opts.fleets?.[acct] : undefined;
    if (other === 'fail') return new Response(JSON.stringify({ success: false, errors: [{ message: 'Authentication error' }] }), { status: 403 });
    const a = `/accounts/${acct}`;
    if (other) {
      if (path === `${a}/workers/workers`) return ok(other.workers);
      if (path === `${a}/workers/scripts`) return ok(other.scripts);
    }
    const m = path.match(/^\/accounts\/[^/]+\/workers\/scripts\/([^/]+)\/(settings|deployments|schedules)$/);
    if (m) {
      const name = decodeURIComponent(m[1]);
      if (m[2] === 'settings') return ok(fleet.settings[name] ?? { bindings: [] });
      if (m[2] === 'deployments') return ok(fleet.deployments[name] ?? { deployments: [] });
      return ok({ schedules: name === 'cron-job' ? [{ cron: '0 * * * *' }] : [] });
    }
    switch (path) {
      case '/accounts': return ok([{ id: 'acc1', name: 'Test account' }, ...Object.keys(opts.fleets ?? {}).map((id) => ({ id, name: `Account ${id}` }))]);
      case '/user/tokens/verify': return ok({ id: 'tok1', status: 'active' });
      case '/user/tokens/tok1':
        return opts.tokenPolicies === null
          ? new Response(JSON.stringify({ success: false, errors: [{ message: 'forbidden' }] }), { status: 403 })
          : ok({ policies: [{ effect: 'allow', permission_groups: opts.tokenPolicies ?? [{ name: 'Workers Scripts Read' }, { name: 'Account Analytics Read' }] }] });
      case `${a}/subscriptions`: return ok([]);
      case `${a}/workers/workers`: return ok(fleet.workers);
      case `${a}/workers/scripts`: return ok(fleet.scripts);
      case `${a}/workers/subdomain`: return ok({ subdomain: 'me' });
      case `${a}/workers/domains`: return ok([]);
      case '/zones': return ok([{ id: 'z1', name: 'example.com' }]);
      case '/zones/z1/workers/routes': return ok([{ id: 'r1', pattern: 'example.com/*', script: 'api' }, { id: 'r2', pattern: 'old.example.com/*', script: 'gone' }]);
      case `${a}/storage/kv/namespaces`: return ok([{ id: 'ns-used', title: 'cache' }, { id: 'ns-sites', title: 'sites' }, { id: 'ns-unused', title: 'forgotten' }]);
      case `${a}/d1/database`: return ok([]);
      case `${a}/r2/buckets`: return ok({ buckets: [] });
      case `${a}/queues`: return ok(opts.queues ?? []);
      case `${a}/access/apps`: if (opts.accessApps) return ok(opts.accessApps); break;
    }
    return new Response(JSON.stringify({ success: false, errors: [{ message: `no fixture for ${path}` }] }), { status: 404 });
  };
  /** The datasets of each combined (aliased) GraphQL request, in order. */
  const graphqlAliases: string[][] = [];
  return { fn: fn as typeof fetch, calls, auth, graphqlAliases };
}

/** The rows one GraphQL dataset query returns in the fake, or the error it fails with. */
function answerDataset(q: string, opts: FakeOptions): { dataset: string; rows: unknown[] } | { error: string } {
  const dataset = q.match(/(\w+)\(limit/)?.[1] ?? '';
  if (q.includes('workersInvocationsScheduled')) {
    if (opts.cronError) return { error: 'dataset not available' };
    return { dataset, rows: opts.cronRuns ?? CRON_JOB_RUNS };
  }
  if (q.includes('status_in')) {
    return { dataset, rows: (opts.exceeded ?? []).map((e) => ({ dimensions: { scriptName: e.scriptName, datetimeHour: e.datetimeHour, status: e.status }, sum: { requests: e.requests } })) };
  }
  if (q.includes('workersInvocationsAdaptive')) {
    if (opts.rejectCpuSum && q.includes('cpuTimeUs')) return { error: 'unknown field cpuTimeUs' };
    if (opts.rejectQuantiles && q.includes('wallTimeP99')) return { error: 'unknown field wallTimeP99' };
    const extras = q.includes('wallTimeP99');
    return {
      dataset,
      rows: (opts.hourly ?? []).map((h) => ({
        dimensions: { scriptName: h.scriptName, datetimeHour: h.datetimeHour },
        sum: { requests: h.requests, errors: h.errors, subrequests: h.subrequests ?? 0, ...(q.includes('cpuTimeUs') ? { cpuTimeUs: h.cpuTimeUs ?? 0 } : {}) },
        quantiles: { cpuTimeP99: 1500, ...(extras ? { cpuTimeP50: 700, wallTimeP50: 12_000, wallTimeP99: 95_000 } : {}) },
      })),
    };
  }
  if (q.includes('kvOperationsAdaptiveGroups') && opts.kvOps) {
    return { dataset, rows: opts.kvOps.map((o) => ({ dimensions: { namespaceId: o.namespaceId, datetimeHour: o.datetimeHour, actionType: o.actionType ?? 'read' }, sum: { requests: o.requests } })) };
  }
  if (q.includes('kvStorageAdaptiveGroups') && opts.kvSizes) {
    return { dataset: 'kvStorageAdaptiveGroups', rows: opts.kvSizes.map((z) => ({ dimensions: { namespaceId: z.namespaceId }, max: { byteCount: z.bytes, keyCount: z.keys } })) };
  }
  return { error: 'dataset not available' };
}
