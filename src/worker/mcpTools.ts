// The tools of the MCP server (mcp.ts): which read-only API route each one reads, and how its answer
// is cut down for a language model. A route decides what a token may see; nothing here adds to it.
// SPDX-License-Identifier: AGPL-3.0-only

import { checkOf, isHiddenEvidence } from '../shared/findings';
import type {
  AccountSummary, AnalyticsView, Finding, FindingListItem, MetricTotals, Overview, PackagesView, ResourcesView, Severity, TimelineEntry, WorkerDetail,
} from '../shared/types';

/** One argument, in the part of JSON Schema that `checkArguments` understands. */
interface Param {
  type: 'string' | 'integer';
  description: string;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  maxLength?: number;
}
export type Args = Record<string, string | number | undefined>;

export interface Tool {
  name: string;
  title: string;
  description: string;
  params: Record<string, Param>;
  required?: string[];
  /** The API route, built from fixed text and encoded arguments only. */
  path: (a: Args) => string;
  shape: (body: never, a: Args) => unknown;
}

const DEFAULT_LIMIT = 25;
const account: Param = { type: 'string', description: 'Account id from list_accounts. Leave it out for the first account this token may read.', maxLength: 64 };
const limit: Param = { type: 'integer', description: `How many to return, ${DEFAULT_LIMIT} by default.`, minimum: 1, maximum: 100 };
const range: Param = { type: 'string', description: 'How far back to look. The period before it, of the same length, is the comparison.', enum: ['24h', '7d', '30d', '90d', '365d'] };
const worker: Param = { type: 'string', description: 'Exact name of a Worker.', maxLength: 200 };

const query = (path: string, q: Args) => {
  const s = Object.entries(q).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');
  return s ? `${path}?${s}` : path;
};

/** The first `limit` items, and how many were left out, so that a model does not take a part for the whole. */
function take<T, R>(list: T[], a: Args, map: (x: T) => R): { total: number; omitted?: number; items: R[] } {
  const n = Number(a.limit ?? DEFAULT_LIMIT);
  return { total: list.length, ...(list.length > n ? { omitted: list.length - n } : {}), items: list.slice(0, n).map(map) };
}

const round = (n: number, digits = 2) => Number(n.toFixed(digits));
const RANK: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };
const worstFirst = (x: Finding, y: Finding) => RANK[x.severity] - RANK[y.severity];
const scriptOf = (script: string) => (script === '*' ? '(whole account)' : script);

function finding(f: Finding | FindingListItem) {
  const evidence = Object.fromEntries(Object.entries(f.evidence).filter(([k]) => !isHiddenEvidence(k)));
  return {
    severity: f.severity, worker: scriptOf(f.script), message: f.message, fix: f.action,
    ...(Object.keys(evidence).length ? { evidence } : {}),
    check: checkOf(f), since: f.firstSeen, status: f.status, docs: f.docsUrl,
  };
}

function metrics(t: MetricTotals) {
  return {
    requests: t.requests, errors: t.errors, errorRate: t.requests ? round(t.errors / t.requests, 4) : 0,
    cpuMsPerRequest: t.requests ? round(t.cpuTimeUs / 1000 / t.requests) : null,
    cpuP99Ms: t.cpuP99, wallP50Ms: t.wallP50, wallP99Ms: t.wallP99,
    subrequests: t.subrequests, limitHits: t.exceeded, cpuLimitHits: t.exceededCpu, memoryLimitHits: t.exceededMemory,
  };
}

/**
 * One side of a deploy, with how much of its 24 hours is stored. A deploy from an hour ago has no
 * "after" yet, and one from before tracking began has neither: zeros would read as "no traffic".
 */
const side = (t: MetricTotals, hours: number) => (hours >= 1
  ? { hours, complete: hours >= 24, requestsPerHour: round(t.requests / hours), ...metrics(t) }
  : 'No data: less than an hour of it is stored. This says nothing about the traffic.');

/** One daily limit. Past it, a projected time would only say "about now". */
const daily = (label: string, used: number, max: number, share: number, at: string | null) => ({
  label, used: round(used), limit: max, share: round(share, 3), ...(share >= 1 ? { reached: true } : { runsOutAt: at }),
});

const counts = (list: Finding[]) => ({
  critical: list.filter((f) => f.severity === 'critical').length,
  warning: list.filter((f) => f.severity === 'warning').length,
  info: list.filter((f) => f.severity === 'info').length,
});

export const TOOLS: Tool[] = [
  {
    name: 'list_accounts',
    title: 'List accounts',
    description: 'The Cloudflare accounts this token may read, with open findings by severity, requests and errors today, and the last scan. Use it when there may be several accounts, to get the id for the other tools.',
    params: {},
    path: () => '/api/accounts',
    shape: (list: AccountSummary[]) => list.map((a) => ({
      id: a.id, label: a.label, plan: a.plan, workers: a.workers, openFindings: a.findings, requestsToday: a.requestsToday, errorsToday: a.errorsToday,
      freeRequestLimitUsed: a.budgetShare === null ? null : round(a.budgetShare, 3), lastScanAt: a.lastScanAt, scansFailing: a.scanFailures > 0,
    })),
  },
  {
    name: 'fleet_status',
    title: 'Fleet status',
    description: 'Start here. How one account is doing now: the Workers that need attention and why, the most serious open findings, how much of each limit is used, storage close to its cap, and on Workers Paid the estimated bill.',
    params: { account, limit: { ...limit, description: 'How many Workers and how many findings to return, 10 by default.' } },
    path: (a) => query('/api/overview', { account: a.account }),
    shape: (o: Overview, a) => {
      const cut = { limit: a.limit ?? 10 };
      const serious = o.findings.filter((f) => f.severity !== 'info').sort(worstFirst);
      return {
        account: o.account, lastScanAt: o.lastScanAt, scansFailing: o.scanHealth.failures > 0, totals: o.totals,
        openFindings: counts(o.findings),
        workersNeedingAttention: take(o.workers.filter((w) => w.topFinding && w.topFinding.severity !== 'info').sort((x, y) => y.score - x.score), cut, (w) => ({
          name: w.name, severity: w.topFinding!.severity, why: w.topFinding!.message, requests24h: w.requests24h, errors24h: w.errors24h, deployedOn: w.deployedOn,
        })),
        findings: take(serious, cut, finding),
        dailyLimits: [
          ...(o.budget ? [daily('Workers requests', o.budget.usedToday, o.budget.limit, o.budget.share, o.budget.projectedLimitAt)] : []),
          ...o.quotas.map((q) => daily(q.label, q.used, q.limit, q.share, q.projectedLimitAt)),
        ],
        storage: o.storage.filter((s) => s.share !== null).slice(0, 5).map((s) => ({ label: s.label, kind: s.kind, bytes: s.bytes, limit: s.limit, share: round(s.share!, 3) })),
        estimatedBillUsd: o.cost,
      };
    },
  },
  {
    name: 'list_findings',
    title: 'List findings',
    description: 'Problems Ambersight found, most serious first, each with the evidence and how to fix it. Info-level findings are housekeeping.',
    params: {
      account, worker, limit,
      status: { type: 'string', description: 'Open by default.', enum: ['open', 'acknowledged', 'snoozed', 'resolved'] },
      severity: { type: 'string', description: 'Only this severity.', enum: ['critical', 'warning', 'info'] },
    },
    path: (a) => query('/api/findings', { account: a.account, status: a.status, worker: a.worker }),
    shape: (list: FindingListItem[], a) => ({
      ...(a.status === 'resolved' ? { looksAt: 'the 200 resolved most recently' } : {}),
      ...take(list.filter((f) => !a.severity || f.severity === a.severity).sort(worstFirst), a, finding),
    }),
  },
  {
    name: 'get_worker',
    title: 'Get one Worker',
    description: 'One Worker: traffic, errors, CPU and wall time against the period before, its last deploys with up to 24 hours before and after each (compare requestsPerHour when one is not complete), open findings, recent changes, cron runs, addresses and bindings. Use it to find out why a Worker has a problem.',
    params: { name: worker, account, range: { ...range, description: `${range.description} 7d by default.` } },
    required: ['name'],
    path: (a) => query(`/api/workers/${encodeURIComponent(String(a.name))}`, { account: a.account, range: a.range }),
    shape: (w: WorkerDetail) => {
      const impact = new Map(w.deployImpact.map((d) => [d.id, d]));
      const open = w.findings.filter((f) => f.status === 'open').sort(worstFirst);
      return {
        name: w.name, existsNow: w.exists, from: w.from, to: w.to, deployedOn: w.deployedOn, compatibilityDate: w.compatibilityDate,
        handlers: w.handlers, groups: w.groups, addresses: w.entryPoints, previewUrls: w.previewsEnabled, logs: w.logsEnabled,
        now: metrics(w.totals), periodBefore: metrics(w.previous),
        openFindings: open.map(finding), otherFindings: w.findings.length - open.length,
        deploys: take([...w.deploys].sort((x, y) => y.createdOn.localeCompare(x.createdOn)), { limit: 10 }, (d) => {
          const i = impact.get(d.id);
          return {
            at: d.createdOn, author: d.author, message: d.message, source: d.source, followedBy: d.correlated,
            ...(i ? {
              before: side(i.before, i.hoursBefore),
              after: side(i.after, i.hoursAfter),
            } : {}),
          };
        }),
        changes: take(w.changes, { limit: 20 }, (c) => c),
        crons: w.crons.length ? { schedules: w.crons, runs: w.cron.reduce((n, c) => n + c.runs, 0), failures: w.cron.reduce((n, c) => n + c.failures, 0) } : null,
        bindings: w.bindings && take(w.bindings, { limit: 60 }, (b) => b),
        listPriceUsd: w.cost,
        packages: w.packages ? { behind: w.packages.packages.filter((p) => p.gap !== 'none' && p.gap !== 'unknown').length, vulnerable: w.packages.packages.filter((p) => p.advisories?.length).length } : null,
      };
    },
  },
  {
    name: 'get_timeline',
    title: 'Get timeline',
    description: 'What changed and when, newest first: deploys (with the findings that started right after), audit log entries, Pages deploys, Cloudflare notifications and incidents. Use it for "what changed before this broke?".',
    params: { account, worker, limit, days: { type: 'integer', description: 'Days back: 7, 14 (default) or 30.', minimum: 1, maximum: 30 } },
    path: (a) => query('/api/timeline', { account: a.account, days: a.days, worker: a.worker }),
    shape: (list: TimelineEntry[], a) => ({
      // The route stops there, so on a busy account the period can be longer than what was seen of it.
      looksAt: `the newest 300 deploys${a.worker ? ' of this Worker' : ', 150 audit log entries and 100 notifications of the account. Name a Worker to see all of its own'}`,
      ...take([...list].sort((x, y) => y.createdOn.localeCompare(x.createdOn)), a,
        (e) => ({ at: e.createdOn, kind: e.kind, worker: scriptOf(e.script), author: e.author, message: e.message, source: e.source, followedBy: e.correlated })),
    }),
  },
  {
    name: 'get_analytics',
    title: 'Get analytics',
    description: 'Trends for one account: totals against the period before, the busiest Workers, those growing fastest and those failing most, the peak day of each daily limit, storage with the date it reaches its cap, the cost per month and Worker (Workers Paid), and how long problems take to resolve.',
    params: { account, range: { ...range, description: `${range.description} 30d by default.` } },
    path: (a) => query('/api/analytics', { account: a.account, range: a.range }),
    shape: (v: AnalyticsView) => {
      const row = (w: AnalyticsView['workers'][number]) => ({
        name: w.name, requests: w.totals.requests, requestsBefore: w.previous.requests, errors: w.totals.errors,
        errorRate: w.totals.requests ? round(w.totals.errors / w.totals.requests, 4) : 0,
      });
      const top = (n: number, by: (w: AnalyticsView['workers'][number]) => number) => v.workers.filter((w) => by(w) > 0).sort((x, y) => by(y) - by(x)).slice(0, n).map(row);
      return {
        from: v.from, to: v.to, historyStart: v.historyStart, plan: v.plan, now: metrics(v.totals), periodBefore: metrics(v.previous), workers: v.workers.length,
        busiest: top(10, (w) => w.totals.requests),
        growingFastest: top(5, (w) => w.totals.requests - w.previous.requests),
        failingMost: top(5, (w) => w.totals.errors),
        dailyLimits: v.quotas.map((q) => {
          const peak = q.days.reduce((m, d) => (d.value > m.value ? d : m), q.days[0]);
          return { label: q.label, limit: q.limit, peakDay: peak?.day, peak: peak ? round(peak.value) : 0 };
        }),
        storage: v.storage.slice(0, 10).map((s) => ({ label: s.label, kind: s.kind, bytes: s.bytes, growthPerDay: s.growthPerDay && Math.round(s.growthPerDay), limit: s.limit, reachesCapOn: s.capDate })),
        costUsd: v.cost && { months: v.cost.months.slice(-3), perWorkerPerMonth: v.cost.perWorker.slice(0, 10), pricesAsOf: v.cost.pricesAsOf, ...(v.cost.doDurationMissing ? { tooLow: 'Some or all of this month\'s Durable Object duration could not be read.' } : {}) },
        medianHoursToResolve: v.reliability.mttrHours,
        deploys: v.deploys.reduce((n, d) => n + d.count, 0), deploysFollowedByFinding: v.deploys.reduce((n, d) => n + d.followedByFinding, 0),
      };
    },
  },
  {
    name: 'list_resources',
    title: 'List storage resources',
    description: 'KV namespaces, D1 databases, R2 buckets and queues: which Workers bind each one, its size, when it was last used and whether it is unused. "outside" means it is used, but not through a binding: do not suggest deleting it.',
    params: {
      account, limit,
      kind: { type: 'string', description: 'Only this kind.', enum: ['kv', 'd1', 'r2', 'queues'] },
      status: { type: 'string', description: 'Only this status. unbound and idle are candidates for cleanup.', enum: ['in-use', 'idle', 'unbound', 'outside'] },
    },
    path: (a) => query('/api/resources', { account: a.account }),
    shape: (v: ResourcesView, a) => ({
      complete: v.ready, ...(v.unreadWorkers?.length ? { bindingsNotReadable: v.unreadWorkers } : {}), idleAfterDays: v.windowDays,
      ...take(v.resources.filter((r) => (!a.kind || r.kind === a.kind) && (!a.status || r.status === a.status)), a, (r) => ({
        kind: r.kind, name: r.name, id: r.id, ...(r.jurisdiction ? { jurisdiction: r.jurisdiction } : {}), status: r.status, boundBy: r.boundBy, lastUsed: r.lastActiveHour, bytes: r.bytes, objects: r.objects,
      })),
    }),
  },
  {
    name: 'list_packages',
    title: 'List outdated and vulnerable npm packages',
    description: 'Direct npm dependencies that are behind the latest release or have a known vulnerability, per Worker. Only for Workers mapped to a repository, with the optional Packages check on.',
    params: { account, worker, limit },
    path: (a) => query('/api/packages', { account: a.account }),
    shape: (v: PackagesView, a) => {
      const workers = v.workers.filter((w) => !a.worker || w.name === a.worker);
      const rows = workers.flatMap((w) => w.packages.filter((p) => p.advisories?.length || (p.gap !== 'none' && p.gap !== 'unknown')).map((p) => ({ w, p })));
      const weight = { major: 0, minor: 1, patch: 2, none: 3, unknown: 3 };
      rows.sort((x, y) => Number(Boolean(y.p.advisories?.length)) - Number(Boolean(x.p.advisories?.length)) || Number(x.p.dev) - Number(y.p.dev) || weight[x.p.gap] - weight[y.p.gap]);
      return {
        checkIsOn: v.enabled, workersChecked: workers.length, notReadable: workers.filter((w) => w.error).map((w) => w.name),
        ...take(rows, a, ({ w, p }) => ({ worker: w.name, package: p.name, installed: p.locked, latest: p.latest, behind: p.gap, devOnly: p.dev, advisories: p.advisories })),
      };
    },
  },
];

export const toolByName = (name: string) => TOOLS.find((t) => t.name === name);

/** A tool as `tools/list` describes it. */
export const describe = (t: Tool) => ({
  name: t.name, title: t.title, description: t.description,
  inputSchema: { type: 'object', properties: t.params, ...(t.required ? { required: t.required } : {}), additionalProperties: false },
  annotations: { title: t.title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
});

/** The arguments if they fit the tool's schema, or a sentence a model can act on. */
export function checkArguments(t: Tool, given: unknown): { args: Args } | { error: string } {
  if (given !== undefined && (typeof given !== 'object' || given === null || Array.isArray(given))) return { error: 'arguments must be an object.' };
  const args: Args = {};
  for (const [k, v] of Object.entries((given ?? {}) as Record<string, unknown>)) {
    if (v === null || v === undefined) continue;
    const p = Object.hasOwn(t.params, k) ? t.params[k] : undefined;
    if (!p) return { error: `${t.name} has no argument "${k.slice(0, 40)}". It takes: ${Object.keys(t.params).join(', ') || 'none'}.` };
    if (p.type === 'integer') {
      if (!Number.isInteger(v) || (v as number) < p.minimum! || (v as number) > p.maximum!) return { error: `${k} must be a whole number from ${p.minimum} to ${p.maximum}.` };
    } else if (typeof v !== 'string' || !v || v.length > (p.maxLength ?? 100)) {
      return { error: `${k} must be text of up to ${p.maxLength ?? 100} characters.` };
    } else if (p.enum && !p.enum.includes(v)) {
      return { error: `${k} must be one of: ${p.enum.join(', ')}.` };
    }
    args[k] = v as string | number;
  }
  const missing = t.required?.find((k) => args[k] === undefined);
  return missing ? { error: `${t.name} needs the argument "${missing}".` } : { args };
}
