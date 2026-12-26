// Read-side views from D1: the overview, the change timeline and the Self-cost panel.
// No Cloudflare API calls happen on page view.
// SPDX-License-Identifier: AGPL-3.0-only

import { resourceLabel } from '../shared/buckets';
import { groupsFor, inScope } from '../shared/config';
import { quoted } from '../shared/findings';
import { grouped } from '../shared/grouped';
import { SEVERITY_WEIGHT, type AccountSummary, type Finding, type Overview, type SelfCost, type Severity, type TimelineEntry, type WorkerSummary } from '../shared/types';
import { FREE_DAILY, STORAGE_LIMITS, type QuotaMetric, type StorageKind } from '../shared/limits';
import type { CostEstimate, PagesSummary, QuotaStatus, StorageStatus } from '../shared/types';
import { FREE_DAILY_REQUESTS, projectLimitTime } from './checks';
import { estimate, monthlyCost, monthUsage, perBilledPeriod } from './cost';
import { accountStateQuery, configFrom, getSettings, isoHour, planFrom, settingsFrom, utcMidnight, type AccountRow, type Preloaded, type Settings } from './db';
import type { Env } from './env';
import { updateNotice } from './scan';
import { activeAccounts } from './scheduler';

const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface FindingRow {
  id: string;
  script: string;
  module: Finding['module'];
  severity: Severity;
  code: string;
  message: string;
  evidence: string;
  action: string;
  docs_url: string | null;
  first_seen: string;
  status: Finding['status'];
}

export const toFinding = (r: FindingRow): Finding => ({
  id: r.id,
  script: r.script,
  module: r.module,
  severity: r.severity,
  code: r.code,
  message: r.message,
  evidence: JSON.parse(r.evidence),
  action: r.action,
  docsUrl: r.docs_url ?? undefined,
  firstSeen: r.first_seen,
  status: r.status,
});

/** Display name: the label from Settings, then the Cloudflare account name, then the ID. */
export const accountLabel = (a: Pick<AccountRow, 'id' | 'name'>, config: ReturnType<typeof configFrom>) => config.accounts[a.id]?.label ?? a.name ?? a.id;

/**
 * The watched account a request names, never a different one: null when it is not watched. With no
 * name, the first watched account. Null before setup. A failed read throws: it says nothing about
 * which accounts are watched, and an empty answer would be taken for "unknown" and could be cached.
 */
export async function pickAccount(env: Env, requested?: string | null, known?: Preloaded): Promise<{ account: AccountRow | null; accounts: AccountRow[] }> {
  const accounts = await activeAccounts(env, undefined, { known: known?.accounts });
  return { account: (requested ? accounts.find((a) => a.id === requested) : accounts[0]) ?? null, accounts };
}

/** What an API token sees instead of the scan error text: that a scan failed, not why. */
const SCAN_FAILED = 'The last scan failed.';
export const coarseOverview = (o: Overview): Overview => ({ ...o, scanHealth: { ...o.scanHealth, lastError: o.scanHealth.lastError ? SCAN_FAILED : null } });
export const coarseAccounts = (list: AccountSummary[]): AccountSummary[] => list.map((a) => ({ ...a, lastError: a.lastError ? SCAN_FAILED : null }));
export const coarseSelfCost = (c: SelfCost): SelfCost => ({ ...c, lastScan: { ...c.lastScan, warnings: c.lastScan.warnings.length ? ['The last scan reported warnings.'] : [] } });

export async function buildOverview(env: Env, requested?: string | null, now = new Date(), known?: Preloaded): Promise<Overview> {
  const db = env.DB;
  const global = known?.settings ?? (await getSettings(db));
  const config = configFrom(global);
  const { account: acct, accounts } = await pickAccount(env, requested, known);
  const A = acct?.id ?? '';
  const plan = planFrom(config, acct?.detected_plan, env.PLAN, A);
  const midnight = isoHour(utcMidnight(now));
  const dayAgo = isoHour(new Date(now.getTime() - DAY));
  const weekStart = isoHour(new Date(utcMidnight(now).getTime() - 6 * DAY));

  const monthStart = isoHour(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)));
  // One read of each range: the last 24 hours (sparklines, today's totals) and the last 7 days by
  // day (weekly sparkline and per-Worker cost). Queries a view does not need read nothing.
  const wantCost = plan === 'paid' && config.modules.cost;
  const none = db.prepare('SELECT 1 WHERE 0');
  const [workers, hourly, daily, findings, entries, quotaToday, quotaMonth, storageR, resNames, pagesR, stateR] = await db.batch([
    db.prepare('SELECT name, deployed_on, modified_on, handlers, tags, workers_dev FROM workers WHERE account = ?1 ORDER BY name').bind(A),
    db.prepare('SELECT script, hour, requests, errors FROM metrics_hourly WHERE account = ?1 AND hour >= ?2').bind(A, dayAgo),
    db.prepare(
      `SELECT script, substr(hour, 1, 10) AS day, SUM(requests) AS requests, SUM(cpu_time_us) AS cpu FROM metrics_hourly
       WHERE account = ?1 AND hour >= ?2 GROUP BY script, day`,
    ).bind(A, weekStart),
    db.prepare(`SELECT * FROM findings WHERE account = ?1 AND status = 'open'`).bind(A),
    db.prepare(`SELECT name, script FROM resources WHERE account = ?1 AND kind IN ('route','domain')`).bind(A),
    db.prepare('SELECT metric, SUM(value) AS v FROM quota_hourly WHERE account = ?1 AND hour >= ?2 GROUP BY metric').bind(A, midnight),
    wantCost
      ? db.prepare(`SELECT metric, SUM(value) AS v, MIN(hour) AS first FROM quota_hourly WHERE account = ?1 AND hour >= ?2 GROUP BY metric, ${perBilledPeriod('substr(hour, 1, 10)')}`).bind(A, monthStart)
      : none,
    db.prepare('SELECT kind, id, bytes FROM storage_sizes WHERE account = ?1').bind(A),
    db.prepare(`SELECT kind, id, name FROM resources WHERE account = ?1 AND kind IN ('d1','kv','r2')`).bind(A),
    config.modules.pages ? db.prepare(`SELECT id, script, extra FROM resources WHERE account = ?1 AND kind = 'pages' ORDER BY id`).bind(A) : none,
    accountStateQuery(db, A),
  ]);
  const settings = settingsFrom(stateR.results);
  const usedToday = Object.fromEntries((quotaToday.results as { metric: QuotaMetric; v: number }[]).map((r) => [r.metric, r.v]));
  const quotas: QuotaStatus[] = plan === 'free'
    ? FREE_DAILY.filter((q) => (usedToday[q.metric] ?? 0) > 0).map((q) => ({
        metric: q.metric, label: q.label, used: usedToday[q.metric], limit: q.limit,
        share: usedToday[q.metric] / q.limit, projectedLimitAt: projectLimitTime(now, usedToday[q.metric], q.limit),
      })).sort((a, b) => b.share - a.share)
    : [];
  const names = new Map((resNames.results as { kind: string; id: string; name: string | null }[]).map((r) => [`${r.kind}|${r.id}`, resourceLabel(r)]));
  const sizes = storageR.results as { kind: StorageKind; id: string; bytes: number }[];
  const caps = STORAGE_LIMITS[plan];
  const PRODUCT: Record<StorageKind, string> = { d1: 'D1', kv: 'KV', r2: 'R2', do: 'Durable Objects' };
  const storage: StorageStatus[] = [];
  const totals = new Map<StorageKind, number>();
  for (const z of sizes) {
    totals.set(z.kind, (totals.get(z.kind) ?? 0) + z.bytes);
    const cap = caps[z.kind].perResource;
    if (cap && z.id !== '*') storage.push({ kind: z.kind, label: names.get(`${z.kind}|${z.id}`) ?? z.id, bytes: z.bytes, limit: cap, share: z.bytes / cap });
  }
  for (const [kind, bytes] of totals) {
    const cap = caps[kind].account;
    storage.push({ kind, label: `All ${PRODUCT[kind]}`, bytes, limit: cap, share: cap ? bytes / cap : null });
  }
  storage.sort((a, b) => (b.share ?? -1) - (a.share ?? -1) || b.bytes - a.bytes);
  let cost: CostEstimate | null = null;
  if (wantCost) {
    const month = quotaMonth.results as { metric: QuotaMetric; v: number; first: string }[];
    const firstHour = month.reduce<string | null>((m, r) => (!m || r.first < m ? r.first : m), null);
    // A week, or as long as there is history: the first scan reads the 48 hours before it.
    const weekFrom = Math.max(Date.parse(weekStart), settings.first_metrics_at ? Date.parse(settings.first_metrics_at) - 2 * DAY : 0);
    cost = estimate(
      now,
      monthUsage(month),
      Object.fromEntries(totals),
      perWorkerWeek(daily.results as { script: string; requests: number; cpu: number | null }[], (now.getTime() - weekFrom) / DAY),
      firstHour,
    );
    cost.budget = config.accounts[A]?.budgetUsd ?? null;
    cost.doDurationMissing = settings.do_usage_missing === '1';
  }

  type W = { name: string; deployed_on: string | null; modified_on: string | null; handlers: string | null; tags: string | null; workers_dev: number | null };
  const all = (workers.results as W[]).map((w) => ({ ...w, groups: groupsFor(config, w.name, w.tags ? JSON.parse(w.tags) : []) }));
  const visible = all.filter((w) => inScope(config, w.name, w.groups));
  const visibleNames = new Set(visible.map((w) => w.name));

  const open = (findings.results as unknown as FindingRow[])
    .map(toFinding)
    .filter((f) => f.script === '*' || visibleNames.has(f.script))
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || (b.firstSeen ?? '').localeCompare(a.firstSeen ?? ''));

  // Last 7 days, daily.
  const days = Array.from({ length: 7 }, (_, i) => new Date(utcMidnight(now).getTime() - (6 - i) * DAY).toISOString().slice(0, 10));
  const dayTotals = new Map<string, { requests: number; errors: number }>();
  for (const r of hourly.results as { script: string; hour: string; requests: number; errors: number }[]) {
    const t = dayTotals.get(r.script) ?? { requests: 0, errors: 0 };
    t.requests += r.requests;
    t.errors += r.errors;
    dayTotals.set(r.script, t);
  }
  const spark7 = new Map<string, number[]>();
  for (const r of daily.results as { script: string; day: string; requests: number }[]) {
    const s = spark7.get(r.script) ?? days.map(() => 0);
    const i = days.indexOf(r.day);
    if (i >= 0) s[i] = r.requests;
    spark7.set(r.script, s);
  }
  const entryBy = grouped((entries.results as { name: string; script: string | null }[]).filter((e) => e.script), (e) => e.script!, (e) => e.name);
  const openBy = grouped(open, (f) => f.script);
  const subdomain = settings.workers_subdomain;

  const summaries: WorkerSummary[] = visible.map((w) => {
    const mine = openBy.get(w.name) ?? [];
    const handlers: string[] = w.handlers ? JSON.parse(w.handlers) : [];
    return {
      name: w.name,
      score: mine.reduce((sum, f) => sum + SEVERITY_WEIGHT[f.severity], 0),
      requests24h: dayTotals.get(w.name)?.requests ?? 0,
      errors24h: dayTotals.get(w.name)?.errors ?? 0,
      spark: spark7.get(w.name) ?? days.map(() => 0),
      deployedOn: w.deployed_on ?? w.modified_on,
      handlers,
      groups: w.groups,
      entryPoints: [...(entryBy.get(w.name) ?? []), ...(w.workers_dev && subdomain ? [`${w.name}.${subdomain}.workers.dev`] : [])],
      topFinding: mine[0] ?? null,
      latestFindingAt: mine.reduce<string | null>((m, f) => (!m || (f.firstSeen ?? '') > m ? (f.firstSeen ?? m) : m), null),
    };
  });
  // Attention score, then most recent finding, then traffic.
  summaries.sort(
    (a, b) => b.score - a.score || (b.latestFindingAt ?? '').localeCompare(a.latestFindingAt ?? '') || b.requests24h - a.requests24h || a.name.localeCompare(b.name),
  );

  // Today (since 00:00 UTC) is part of the last 24 hours already read.
  const t = { requests: 0, errors: 0 };
  for (const r of hourly.results as { hour: string; requests: number; errors: number }[]) {
    if (r.hour >= midnight) {
      t.requests += r.requests;
      t.errors += r.errors;
    }
  }
  // Pages Functions run as a Worker named after the project (production_script_name), so their
  // requests are in metrics_hourly under that name.
  const pages: PagesSummary[] = config.modules.pages
    ? (pagesR.results as { id: string; script: string | null; extra: string | null }[]).map((r) => {
        const x = r.extra ? (JSON.parse(r.extra) as Omit<PagesSummary, 'name' | 'requests24h'>) : { subdomain: null, domains: [], latest: null };
        return { name: r.id, subdomain: x.subdomain ?? null, domains: x.domains ?? [], latest: x.latest ?? null, requests24h: r.script ? (dayTotals.get(r.script)?.requests ?? 0) : 0 };
      })
    : [];
  return {
    account: acct ? { id: acct.id, label: accountLabel(acct, config), plan } : null,
    accountCount: accounts.length,
    scanHealth: {
      failures: Number(settings.scan_failures ?? 0),
      lastError: settings.last_scan_error ?? null,
      lastAttemptAt: settings.last_attempt_at ?? null,
    },
    lastScanAt: settings.last_scan_at ?? null,
    setupDone: global.setup_done === '1',
    update: updateNotice(global),
    totals: {
      workers: summaries.length,
      needAttention: summaries.filter((s) => s.score > 0).length,
      requestsToday: t.requests,
      errorsToday: t.errors,
    },
    budget:
      plan === 'free'
        ? {
            plan,
            limit: FREE_DAILY_REQUESTS,
            usedToday: t.requests,
            share: t.requests / FREE_DAILY_REQUESTS,
            projectedLimitAt: projectLimitTime(now, t.requests),
            warnAt: config.thresholds.budgetWarn,
            criticalAt: config.thresholds.budgetCritical,
          }
        : null,
    quotas,
    storage,
    cost,
    pages,
    features: { queue: Boolean(env.SCAN_QUEUE), ai: Boolean(env.AI), turnstile: Boolean(env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET), github: Boolean(env.GITHUB_TOKEN) },
    findings: open,
    housekeeping: housekeepingSummary(open, sizes, totals, caps, cost !== null, Number(settings.hk_resolved_7d ?? 0) || 0),
    workers: summaries,
    groups: [...new Set(visible.flatMap((w) => w.groups))].sort(),
  };
}

/**
 * What deleting the unused storage in Housekeeping (not bound, or bound but idle) would free, per
 * kind and against the account allowance, and the monthly storage cost it saves when the cost
 * estimate is on. Storage that still has operations is left out.
 */
export function housekeepingSummary(
  open: Finding[], sizes: { kind: StorageKind; id: string; bytes: number }[], totals: Map<StorageKind, number>,
  caps: Record<StorageKind, { account: number | null }>, withCost: boolean, resolvedThisWeek: number,
): Overview['housekeeping'] {
  const sizeOf = new Map(sizes.map((z) => [`${z.kind}|${z.id}`, z.bytes]));
  const freed = new Map<StorageKind, number>();
  for (const f of open) {
    const m = /^(?:unbound|bound-idle)-(kv|d1|r2)-(.+)$/.exec(f.code);
    if (f.module !== 'zombies' || !m || f.evidence.stillUsed === 'yes') continue;
    const bytes = sizeOf.get(`${m[1]}|${m[2]}`);
    if (bytes) freed.set(m[1] as StorageKind, (freed.get(m[1] as StorageKind) ?? 0) + bytes);
  }
  const frees = [...freed].map(([kind, bytes]) => ({ kind, bytes, share: caps[kind].account ? bytes / caps[kind].account! : null }))
    .sort((a, b) => b.bytes - a.bytes);
  let monthlySaving: number | null = null;
  if (withCost && frees.length) {
    const now = Object.fromEntries(totals);
    const after = Object.fromEntries([...totals].map(([k, v]) => [k, Math.max(0, v - (freed.get(k) ?? 0))]));
    monthlySaving = Math.max(0, monthlyCost({}, now).total - monthlyCost({}, after).total);
  }
  return { frees, monthlySaving, resolvedThisWeek };
}

/** Requests and CPU per Worker from the daily rows, scaled to 7 days for the cost estimate. */
function perWorkerWeek(rows: { script: string; requests: number; cpu: number | null }[], days: number): { name: string; requests: number; cpuMs: number }[] {
  const by = new Map<string, { name: string; requests: number; cpuMs: number }>();
  for (const r of rows) {
    const w = by.get(r.script) ?? { name: r.script, requests: 0, cpuMs: 0 };
    w.requests += r.requests;
    w.cpuMs += (r.cpu ?? 0) / 1000;
    by.set(r.script, w);
  }
  const scale = 7 / Math.max(1, days);
  return [...by.values()].map((w) => ({ name: w.name, requests: w.requests * scale, cpuMs: w.cpuMs * scale }));
}

/** Deploys one timeline holds. Past them the oldest one listed is marked, so that the page can say so. */
const TIMELINE_DEPLOYS = 300;

/**
 * M8: every deployment across the fleet, newest first, with correlated findings marked. With `worker`,
 * only that Worker's deploys and audit entries, however busy the rest of the account is.
 */
export async function buildTimeline(env: Env, account: string, days = 14, worker: string | null = null, loaded?: Settings): Promise<TimelineEntry[]> {
  const db = env.DB;
  const settings = loaded ?? (await getSettings(db));
  const config = configFrom(settings);
  const since = new Date(Date.now() - days * DAY).toISOString();
  const [deps, workers, findings, alerts, audit, incidents, pagesR] = await db.batch([
    db.prepare(`SELECT script, id, created_on, author, message, source FROM deployments WHERE account = ?1 AND created_on >= ?2 AND (?3 IS NULL OR script = ?3) ORDER BY created_on DESC LIMIT ${TIMELINE_DEPLOYS + 1}`).bind(account, since, worker),
    db.prepare('SELECT name, tags FROM workers WHERE account = ?1').bind(account),
    db.prepare(`SELECT code, evidence FROM findings WHERE account = ?1 AND status <> 'resolved' AND evidence LIKE '%deployId%'`).bind(account),
    db.prepare('SELECT id, sent, alert_type, name, description FROM cf_alerts WHERE account = ?1 AND sent >= ?2 ORDER BY sent DESC LIMIT 100').bind(account, since),
    db.prepare(
      `SELECT id, at, actor, action, description, product, resource_type, resource_id FROM audit_events
       WHERE account = ?1 AND at >= ?2 AND (?3 IS NULL OR resource_id = ?3) ORDER BY at DESC LIMIT 300`,
    ).bind(account, since, worker),
    db.prepare('SELECT id, name, impact, status, created_at, resolved_at, url FROM cf_incidents WHERE created_at >= ?1 ORDER BY created_at DESC LIMIT 50').bind(since),
    db.prepare(`SELECT id, extra FROM resources WHERE account = ?1 AND kind = 'pages'`).bind(account),
  ]);
  type Audit = { id: string; at: string; actor: string | null; action: string | null; description: string | null; product: string | null; resource_type: string | null; resource_id: string | null };
  // An audit entry can be about a person too. A name that is no Worker here finds none, so that a
  // guessed address or member id is not confirmed by the time of its entry.
  const known = !worker || (workers.results as { name: string }[]).some((w) => w.name === worker);
  const auditRows = known ? (audit.results as Audit[]) : [];
  // With recording off nothing is shown, even while the stored names are still being erased.
  const recorded = config.recordAttribution;
  const tags = new Map((workers.results as { name: string; tags: string | null }[]).map((w) => [w.name, w.tags ? (JSON.parse(w.tags) as string[]) : []]));
  const correlated = new Map<string, string[]>();
  for (const f of findings.results as { code: string; evidence: string }[]) {
    const id = (JSON.parse(f.evidence) as { deployId?: string }).deployId;
    if (id) correlated.set(id, [...(correlated.get(id) ?? []), f.code]);
  }
  const deployRows = deps.results as { script: string; id: string; created_on: string; author: string | null; message: string | null; source: string | null }[];
  const deploys: TimelineEntry[] = deployRows.slice(0, TIMELINE_DEPLOYS)
    .map((d) => ({ d, groups: groupsFor(config, d.script, tags.get(d.script) ?? []) }))
    .filter(({ d, groups }) => inScope(config, d.script, groups))
    .map(({ d, groups }) => ({
      kind: 'deploy' as const,
      script: d.script,
      id: d.id,
      createdOn: d.created_on,
      // A deploy from CI or the dashboard may carry no author: take it from the audit log.
      author: recorded ? d.author ?? auditActor(auditRows, d.script, d.created_on) : null,
      ...(recorded ? {} : { authorNotRecorded: true as const }),
      message: d.message,
      source: d.source,
      groups,
      correlated: correlated.get(d.id) ?? [],
    }));
  if (deployRows.length > TIMELINE_DEPLOYS && deploys.length) deploys[deploys.length - 1].moreBefore = true;
  // Cloudflare's own notifications: account-wide, so they show under every group.
  const cf: TimelineEntry[] = (alerts.results as { id: string; sent: string; alert_type: string | null; name: string | null; description: string | null }[]).map((a) => ({
    kind: 'cf-alert',
    script: '*',
    id: `cf-${a.id}`,
    createdOn: a.sent,
    author: 'Cloudflare',
    message: a.description || a.name,
    source: a.name ?? a.alert_type,
    groups: [],
    correlated: [],
  }));
  // Audit log: changes to things Ambersight watches, not every API read.
  const RELEVANT = /worker|script|route|domain|pages|dns|ssl|certificate|access|member|token|d1|kv|r2|queue|zone/i;
  const auditEntries: TimelineEntry[] = auditRows
    .filter((a) => RELEVANT.test(`${a.product ?? ''} ${a.resource_type ?? ''}`))
    .slice(0, 150)
    .map((a) => ({
      kind: 'audit',
      script: a.resource_id && tags.has(a.resource_id) ? a.resource_id : '*',
      id: `audit-${a.id}`,
      createdOn: a.at,
      author: recorded ? a.actor : null,
      ...(recorded ? {} : { authorNotRecorded: true as const }),
      message: a.description || `${a.action ?? 'change'} ${a.resource_type ?? ''}`.trim(),
      source: a.product ?? a.resource_type,
      groups: [],
      correlated: [],
    }));
  const incidentEntries: TimelineEntry[] = config.modules.incidents
    ? (incidents.results as { id: string; name: string; impact: string | null; status: string | null; created_at: string; resolved_at: string | null; url: string | null }[]).map((i) => ({
        kind: 'incident',
        script: '*',
        id: `incident-${i.id}`,
        createdOn: i.created_at,
        author: 'cloudflarestatus.com',
        message: `${i.name}${i.resolved_at ? ` (resolved ${i.resolved_at.slice(0, 16).replace('T', ' ')} UTC)` : ' (not resolved yet)'}`,
        source: i.impact && i.impact !== 'none' ? `${i.impact} impact` : null,
        groups: [],
        correlated: [],
      }))
    : [];
  const pagesEntries: TimelineEntry[] = (pagesR.results as { id: string; extra: string | null }[]).flatMap((r) => {
    const latest = r.extra ? (JSON.parse(r.extra) as { latest?: { id: string; createdOn: string; status: string; stage: string; environment: string; branch: string | null } | null }).latest : null;
    if (!latest || latest.createdOn < since) return [];
    return [{
      kind: 'pages' as const,
      script: r.id,
      id: `pages-${latest.id}`,
      createdOn: latest.createdOn,
      author: null,
      message: `${latest.environment || 'Pages'} deploy${latest.branch ? ` of ${quoted(latest.branch)}` : ''}: ${latest.status === 'failure' ? `failed at ${latest.stage}` : latest.status || 'in progress'}`,
      source: 'Pages',
      groups: [],
      correlated: latest.status === 'failure' ? ['deploy-failed'] : [],
    }];
  });
  return [...deploys, ...cf, ...auditEntries, ...incidentEntries, ...pagesEntries].sort((a, b) => b.createdOn.localeCompare(a.createdOn));
}

/** The person behind a change to a Worker within 5 minutes of `at`, from the audit log. */
function auditActor(rows: { at: string; actor: string | null; resource_id: string | null }[], script: string, at: string): string | null {
  const t = new Date(at).getTime();
  return rows.find((r) => r.actor && r.resource_id === script && Math.abs(new Date(r.at).getTime() - t) <= 5 * 60_000)?.actor ?? null;
}

export async function buildSelfCost(env: Env, account: string): Promise<SelfCost> {
  const db = env.DB;
  const [stateR, usageR] = await db.batch([
    accountStateQuery(db, account),
    // Oldest first: the panel reads the last day as today and draws the bars left to right.
    db.prepare('SELECT * FROM usage_daily WHERE day >= ?1 ORDER BY day').bind(new Date(Date.now() - 7 * DAY).toISOString().slice(0, 10)),
  ]);
  const settings = settingsFrom(stateR.results);
  const results = usageR.results as { day: string; cron_runs: number; api_requests: number; subrequests: number; rows_read: number; rows_written: number }[];
  return {
    days: results.map((r) => ({ day: r.day, cronRuns: r.cron_runs, apiRequests: r.api_requests, subrequests: r.subrequests, rowsRead: r.rows_read, rowsWritten: r.rows_written })),
    lastScan: {
      at: settings.last_scan_at ?? null,
      subrequests: Number(settings.last_scan_calls ?? 0),
      durationMs: Number(settings.last_scan_ms ?? 0),
      warnings: settings.last_scan_warnings ? JSON.parse(settings.last_scan_warnings) : [],
    },
    allowances: { requestsPerDay: FREE_DAILY_REQUESTS, subrequestsPerRun: 50, rowsWrittenPerDay: 100_000, rowsReadPerDay: 5_000_000 },
  };
}

/** The "All accounts" view: one row per watched account. */
export async function buildAccounts(env: Env, now = new Date(), known?: Preloaded): Promise<AccountSummary[]> {
  const db = env.DB;
  const config = configFrom(known?.settings ?? (await getSettings(db)));
  const accounts = await activeAccounts(env, now, { known: known?.accounts });
  const ids = JSON.stringify(accounts.map((a) => a.id));
  const [counts, today, state, workers] = await db.batch([
    db.prepare(
      `SELECT account, severity, COUNT(*) AS n FROM findings WHERE status = 'open' AND account IN (SELECT value FROM json_each(?1))
       GROUP BY account, severity`,
    ).bind(ids),
    db.prepare(
      `SELECT account, COALESCE(SUM(requests),0) AS requests, COALESCE(SUM(errors),0) AS errors FROM metrics_hourly
       WHERE hour >= ?2 AND account IN (SELECT value FROM json_each(?1)) GROUP BY account`,
    ).bind(ids, isoHour(utcMidnight(now))),
    db.prepare(
      `SELECT account, key, value FROM account_state WHERE key IN ('last_scan_at', 'scan_failures', 'last_scan_error')
       AND account IN (SELECT value FROM json_each(?1))`,
    ).bind(ids),
    db.prepare(`SELECT account, COUNT(*) AS n FROM workers WHERE account IN (SELECT value FROM json_each(?1)) GROUP BY account`).bind(ids),
  ]);
  const sev = new Map<string, Record<Severity, number>>();
  for (const r of counts.results as { account: string; severity: Severity; n: number }[]) {
    const m = sev.get(r.account) ?? { critical: 0, warning: 0, info: 0 };
    m[r.severity] = r.n;
    sev.set(r.account, m);
  }
  const t = new Map((today.results as { account: string; requests: number; errors: number }[]).map((r) => [r.account, r]));
  const st = new Map<string, Record<string, string>>();
  for (const r of state.results as { account: string; key: string; value: string }[]) st.set(r.account, { ...(st.get(r.account) ?? {}), [r.key]: r.value });
  const w = new Map((workers.results as { account: string; n: number }[]).map((r) => [r.account, r.n]));
  return accounts.map((a) => {
    const plan = planFrom(config, a.detected_plan, env.PLAN, a.id);
    const requests = t.get(a.id)?.requests ?? 0;
    const s = st.get(a.id) ?? {};
    return {
      id: a.id,
      label: accountLabel(a, config),
      plan,
      workers: w.get(a.id) ?? 0,
      findings: sev.get(a.id) ?? { critical: 0, warning: 0, info: 0 },
      requestsToday: requests,
      errorsToday: t.get(a.id)?.errors ?? 0,
      budgetShare: plan === 'free' ? requests / FREE_DAILY_REQUESTS : null,
      lastScanAt: s.last_scan_at ?? null,
      scanFailures: Number(s.scan_failures ?? 0),
      lastError: s.last_scan_error ?? null,
    };
  });
}

