// Read-only Cloudflare API client. Every method is a GET or a GraphQL query.
// SPDX-License-Identifier: AGPL-3.0-only

import { bucketId } from '../shared/buckets';
import { isGithubRepo, isRepoDir } from '../shared/config';
import type { QuotaMetric, StorageKind } from '../shared/limits';
import type { BuildSource } from '../shared/types';
import { OUTBOUND_TIMEOUT_MS } from './net';

const API = 'https://api.cloudflare.com/client/v4';

export class CfApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** The cron-run query hit its row limit, so per-Worker counts would be arbitrary. */
export class CronRunsTruncated extends Error {
  constructor(readonly limit: number) {
    super(`More than ${limit.toLocaleString('en-US')} scheduled runs in 24 hours, too many to count in one query.`);
  }
}

/** An outage or a limit that the next scan may not meet, as opposed to a field or dataset the account lacks. */
export function isTransient(e: unknown): boolean {
  if (!(e instanceof CfApiError)) return true; // the request itself failed
  return e.status >= 500 || e.status === 429 || /time[d ]?\s?out|try again|temporar|internal|rate limit|too many requests|unavailable right now/i.test(e.message);
}

const HOUR = 3_600_000;
const CRON_RUNS_LIMIT = 10_000;
/** Rows a GraphQL dataset answers with at most. An answer of that size was cut off somewhere. */
const ROW_LIMIT = 10_000;
/** Pages read of each storage list at most, a thousand entries each (a hundred for Queues). */
const STORAGE_PAGES = 5;
/** Cloudflare gives Pages projects ten at a time. */
const PAGES_PER_PAGE = 10;

export interface ApiWorker {
  /** The Worker's immutable id, which Access destinations name instead of its name. */
  id?: string;
  name: string;
  created_on?: string;
  updated_on?: string;
  deployed_on?: string | null;
  logpush?: boolean;
  observability?: { enabled?: boolean; head_sampling_rate?: number; logs?: { enabled?: boolean } };
  subdomain?: { enabled?: boolean; previews_enabled?: boolean };
  tags?: string[];
}

export interface ApiScript {
  id: string;
  /** The Worker's immutable id. The Workers Builds API knows a Worker by this, not by its name. */
  tag?: string;
  compatibility_date?: string;
  compatibility_flags?: string[];
  handlers?: string[];
  /** False for the Service Worker syntax, and also for a Worker that is only static assets. */
  has_modules?: boolean;
  has_assets?: boolean;
  usage_model?: string;
  created_on?: string;
  modified_on?: string;
}

/** One binding, reduced to what the checks need. */
export interface Binding {
  type: string;
  name: string;
  /** Resource the binding points at: KV namespace id, D1 id, bucket, queue or service name. */
  target?: string;
  /** R2 only: "default", "eu"… Missing on a binding stored by a version up to 1.1.6, which did not keep it. */
  jurisdiction?: string;
}

export interface ScriptSettings {
  bindings: Binding[];
  compatibility_flags: string[];
  tail_consumers: string[];
  /** limits.cpu_ms, when the Worker sets its own CPU limit. */
  cpu_ms: number | null;
}

export interface Deployment {
  id: string;
  created_on: string;
  author: string | null;
  message: string | null;
  source: string | null;
  /** Traffic split between versions; more than one entry is a gradual rollout. */
  versions: { id: string; percentage: number }[];
}

export interface Zone {
  id: string;
  name: string;
}

export interface CertPack {
  id: string;
  type: string;
  status: string;
  hosts: string[];
  /** Earliest expiry among the pack's certificates. */
  expiresOn: string | null;
  errors: string[];
}

export interface DnsTarget {
  id: string;
  name: string;
  target: string;
}

export interface PagesProject {
  name: string;
  subdomain: string | null;
  domains: string[];
  productionScript: string | null;
  usesFunctions: boolean;
  latest: { id: string; createdOn: string; status: string; stage: string; environment: string; branch: string | null } | null;
}

export interface AuditEvent {
  id: string;
  at: string;
  actor: string | null;
  action: string;
  description: string | null;
  product: string | null;
  resourceType: string | null;
  resourceId: string | null;
  result: string | null;
}

export interface D1Query {
  databaseId: string;
  query: string;
  rowsRead: number;
  rowsReturned: number;
  runs: number;
}

/** A Cloudflare spending limit (`blocks`) or spending e-mail alert, for one product. */
export interface SpendPolicy {
  id: string;
  /** workers or durable_objects. */
  product: string;
  blocks: boolean;
  thresholdCents: number;
  /** below_limit, limit_reached, no_current_period, or unavailable when Cloudflare gave none. */
  status: string;
  balanceCents: number | null;
  periodEnd: string | null;
}

export interface D1IndexAdvice {
  databaseId: string;
  /** One CREATE INDEX statement, written by Cloudflare's model and not tested against the schema. */
  sql: string;
  high: boolean;
  at: string;
  /** Over the day the suggestion is based on. */
  rowsRead: number;
  runs: number;
}

export interface QueueActivity {
  id: string;
  /** Average number of messages waiting, per hour in which the queue was used. */
  waiting: Record<string, number>;
  /** Messages deleted in the last 24 hours after failing every retry, with no dead-letter queue to go to. */
  lost: number;
}

export interface HourlyRow {
  script: string;
  hour: string;
  requests: number;
  errors: number;
  subrequests: number;
  cpuP99: number | null;
  /** Null when the account was asked without it. */
  cpuTimeUs: number | null;
  /** Median CPU time and wall time, ms; absent when the account's schema rejects these fields. */
  cpuP50?: number | null;
  wallP50?: number | null;
  wallP99?: number | null;
}

export interface CronRunRow {
  script: string;
  hour: string;
  runs: number;
  failures: number;
  cpuMaxMs: number | null;
}

export interface ResourceOps {
  kind: 'd1' | 'kv' | 'r2' | 'do' | 'queues';
  resource: string;
  hour: string;
  ops: number;
  /** Quota usage carried by the same rows: D1 rows, KV operations by type, Queue operations. */
  metrics?: Partial<Record<QuotaMetric, number>>;
  /** The operation split the richer queries return, kept per resource (D1 and KV). */
  split?: OpsSplit;
  /** R2: the operations that say somebody uses the bucket. Missing when that is all of them. */
  used?: number;
}

/** D1: rows read and written, read and write queries. KV: reads, writes, deletes, lists. */
export interface OpsSplit {
  rowsRead?: number;
  rowsWritten?: number;
  reads?: number;
  writes?: number;
  deletes?: number;
  lists?: number;
}

/** Invocations that hit a limit, per Worker and hour, by limit. */
export interface ExceededRow {
  script: string;
  hour: string;
  count: number;
  cpu: number;
  memory: number;
}

/** Account-wide usage for one metric and hour. */
export interface QuotaRow {
  metric: QuotaMetric;
  hour: string;
  value: number;
}

export interface StorageSize {
  kind: StorageKind;
  /** Database ID, namespace ID or bucket name; "*" for the account total (Durable Objects). */
  id: string;
  bytes: number;
  objects?: number;
}

export interface CfAlert {
  id: string;
  sent: string;
  alertType: string;
  name: string;
  description: string;
}

/** Hostnames and Workers that an Access application applies to. */
export interface AccessTargets {
  domains: string[];
  /** Names of the Workers covered completely, and of those whose previews are. */
  workers: string[];
  previewWorkers: string[];
  allWorkers: boolean;
  allPreviews: boolean;
}

/**
 * What one Access application protects, and what it leaves open to everyone, as stored with the
 * inventory. One application can do both. Rows from before 1.1.6 have only `domains`.
 */
export interface AccessApp extends AccessTargets {
  open: AccessTargets;
}

type AccessRule = { everyone?: unknown; group?: unknown; ip?: { ip?: string }; [other: string]: unknown };
interface AccessPolicy { decision?: string; include?: AccessRule[]; require?: AccessRule[] }

/** Also a rule group, which the answer names without its rules: it can hold Everyone. */
const matchesAnyone = (r: AccessRule) => r.everyone !== undefined || r.group !== undefined || r.ip?.ip === '0.0.0.0/0' || r.ip?.ip === '::/0';

/**
 * True when a visitor gets through without signing in. Cloudflare looks at Bypass and Service Auth
 * policies before Allow and Block, so one that includes everyone opens the application whatever else
 * it has. A Bypass whose rules are not in the answer counts as open too: a doubt should raise a finding.
 */
export function opensToEveryone(policies: AccessPolicy[] | undefined): boolean {
  return (policies ?? []).some((p) => (p.decision === 'bypass' && !p.include?.length)
    || ((p.decision === 'bypass' || p.decision === 'non_identity') && Boolean(p.include?.some(matchesAnyone)) && (p.require ?? []).every(matchesAnyone)));
}

export interface InventoryItem {
  kind: 'kv' | 'd1' | 'r2' | 'queues' | 'route' | 'domain' | 'access' | 'pages' | 'cert' | 'dns';
  id: string;
  name: string | null;
  script: string | null;
  extra?: Record<string, unknown>;
}

const enc = encodeURIComponent;

/**
 * Access applications per request, and requests at most. Without `per_page` a page is short. An account
 * may have 500 (cloudflare-one/account-limits), so one request is enough unless that was raised.
 */
const ACCESS_PAGE = 500;
const ACCESS_PAGES = 5;

/** Accounts per request (Cloudflare gives at most 50), and requests at most: 500 accounts. */
const ACCOUNT_PAGE = 50;
const ACCOUNT_PAGES = 10;

/** Cloudflare calls one Settings request may spend on Workers Builds, well inside the Free plan's 50. */
const BUILD_SOURCE_CALLS = 30;

type RawTrigger = {
  external_script_id?: unknown;
  root_directory?: unknown;
  deleted_on?: unknown;
  repo_connection?: { provider_type?: unknown; provider_account_name?: unknown; repo_name?: unknown; deleted_on?: unknown } | null;
};

/** True when Cloudflare refuses Workers Builds reads for this token, not just this one request. */
export function buildsRefused(e: unknown): e is CfApiError {
  return e instanceof CfApiError && (e.status === 401 || e.status === 403 || /invalid token|authentication/i.test(e.message));
}

/**
 * Every build trigger in an answer. The triggers list is documented only as "unknown", and the
 * latest-builds answer is a map whose key is not documented, so this looks for the trigger shape
 * (an object with a `repo_connection`) wherever it sits, a few levels deep.
 */
function findTriggers(value: unknown, path: string[] = [], out: { trigger: RawTrigger; path: string[] }[] = []): { trigger: RawTrigger; path: string[] }[] {
  if (!value || typeof value !== 'object' || path.length > 5 || out.length >= 500) return out;
  if (Array.isArray(value)) {
    for (const v of value) findTriggers(v, [...path, ''], out);
    return out;
  }
  const o = value as Record<string, unknown>;
  if (o.repo_connection && typeof o.repo_connection === 'object') {
    out.push({ trigger: o as RawTrigger, path });
    return out;
  }
  for (const [k, v] of Object.entries(o)) findTriggers(v, [...path, k], out);
  return out;
}

/** A live trigger as a build source, or null. Values are tested as a saved mapping's would be. */
function toBuildSource(t: RawTrigger): BuildSource | null {
  const rc = t.repo_connection;
  if (!rc || rc.deleted_on || t.deleted_on) return null;
  const provider = typeof rc.provider_type === 'string' && /^[a-z_]{1,30}$/.test(rc.provider_type) ? rc.provider_type : '';
  if (!provider) return null;
  // Another provider is reported so that Settings can say so, without relaying names it cannot test.
  if (provider !== 'github') return { provider, repo: '', rootDir: '' };
  const repo = `${typeof rc.provider_account_name === 'string' ? rc.provider_account_name : ''}/${typeof rc.repo_name === 'string' ? rc.repo_name : ''}`;
  if (!isGithubRepo(repo)) return null;
  const root = typeof t.root_directory === 'string' ? t.root_directory.trim().replace(/^(?:\.?\/)+|\/+$/g, '') : '';
  // A root directory a mapping could not hold (odd characters) is left out; the repository is still right.
  return { provider, repo, rootDir: root && root !== '.' && isRepoDir(root) ? root : '' };
}

export class CfClient {
  /** Subrequests made by this client in the current invocation. */
  calls = 0;
  /** Datasets of which even the shortest window was cut off, so some of their rows are missing. */
  readonly cutOff = new Set<string>();
  /** Whether there are calls to spare for reading a window that was cut off again in two halves. */
  maySplit = () => false;

  constructor(private readonly token: string, readonly accountId: string) {}

  private static async request<T>(token: string, path: string, extra: Record<string, string> = {}): Promise<{ result: T; status: number; info?: { cursor?: string; total_pages?: number } }> {
    const res = await fetch(`${API}${path}`, { headers: { ...extra, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS) });
    const body = (await res.json().catch(() => ({ success: false }))) as { success: boolean; result: T; result_info?: { cursor?: string; total_pages?: number }; errors?: { message: string }[] };
    if (!body.success) throw new CfApiError(body.errors?.[0]?.message ?? `GET ${path} failed (${res.status})`, res.status);
    return { result: body.result, status: res.status, info: body.result_info };
  }

  /** Accounts the token can see, page by page. `pages` limits how many are read. */
  static async accounts(token: string, pages = ACCOUNT_PAGES): Promise<{ id: string; name: string }[]> {
    const all: { id: string; name: string }[] = [];
    for (let page = 1; page <= pages; page++) {
      const { result, info } = await CfClient.request<{ id: string; name: string }[]>(token, `/accounts?per_page=${ACCOUNT_PAGE}&page=${page}`);
      all.push(...result);
      if (result.length < ACCOUNT_PAGE || page >= (info?.total_pages ?? Infinity)) break;
    }
    return all;
  }

  /** Finds the account the token belongs to (first one if several). */
  static async resolveAccountId(token: string): Promise<string> {
    const list = await CfClient.accounts(token, 1);
    if (!list.length) throw new CfApiError('The token cannot see any account', 403);
    return list[0].id;
  }

  private async get<T>(path: string): Promise<T> {
    this.calls++;
    return (await CfClient.request<T>(this.token, path)).result;
  }

  private async getPaged<T>(path: string, headers?: Record<string, string>) {
    this.calls++;
    return CfClient.request<T>(this.token, path, headers);
  }

  async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    this.calls++;
    const res = await fetch(`${API}/graphql`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => ({}))) as { data?: T; errors?: { message: string }[] | null };
    if (body.errors?.length || !body.data) throw new CfApiError(body.errors?.[0]?.message ?? 'GraphQL query failed', res.status);
    return body.data;
  }

  private window(since: Date, until: Date) {
    return { account: this.accountId, since: since.toISOString(), until: until.toISOString() };
  }

  /** A list read page by page, at most `max` pages. `complete` is false when there was more. */
  private async list<T>(path: string, size: number, max: number): Promise<{ items: T[]; complete: boolean }> {
    const items: T[] = [];
    for (let page = 1; page <= max; page++) {
      const { result, info } = await this.getPaged<T[]>(`${path}${path.includes('?') ? '&' : '?'}per_page=${size}&page=${page}`);
      items.push(...(result ?? []));
      if ((result ?? []).length < size || page >= (info?.total_pages ?? Infinity)) return { items, complete: true };
    }
    return { items, complete: false };
  }

  /**
   * Reads [since, until) in one go, or in halves when the answer was cut off at the row limit, and
   * again until every part fits. Always split on the hour, so no hour is stored from half its rows.
   */
  private async inFull<T>(dataset: string, since: Date, until: Date, read: (from: Date, to: Date) => Promise<{ value: T; rows: number }>): Promise<T[]> {
    const { value, rows } = await read(since, until);
    if (rows < ROW_LIMIT) return [value];
    const next = (Math.floor(since.getTime() / HOUR) + 1) * HOUR;
    if (next >= until.getTime() || !this.maySplit()) {
      this.cutOff.add(dataset);
      return [value];
    }
    const middle = new Date(Math.max(next, Math.floor((since.getTime() + until.getTime()) / 2 / HOUR) * HOUR));
    return [...(await this.inFull(dataset, since, middle, read)), ...(await this.inFull(dataset, middle, until, read))];
  }

  // ---- Token -------------------------------------------------------------

  /** Verifies the token. User tokens and account-owned tokens use different endpoints. */
  async verifyToken(): Promise<{ id: string; status: string; owner: 'user' | 'account'; expiresOn: string | null }> {
    type R = { id: string; status: string; expires_on?: string | null };
    try {
      const r = await this.get<R>('/user/tokens/verify');
      return { id: r.id, status: r.status, owner: 'user', expiresOn: r.expires_on ?? null };
    } catch (e) {
      const r = await this.get<R>(`/accounts/${this.accountId}/tokens/verify`);
      return { id: r.id, status: r.status, owner: 'account', expiresOn: r.expires_on ?? null };
    }
  }

  /** Cloudflare's own notifications sent to this account (Notifications Read). */
  async alertHistory(since: Date): Promise<CfAlert[]> {
    type R = { id: string; sent: string; alert_type?: string; name?: string; description?: string; alert_body?: string };
    const r = await this.get<R[]>(`/accounts/${this.accountId}/alerting/v3/history?per_page=50&since=${enc(since.toISOString())}`);
    return (r ?? []).map((a) => ({
      id: a.id,
      sent: a.sent,
      alertType: a.alert_type ?? '',
      name: a.name ?? a.alert_type ?? 'Cloudflare notification',
      description: (a.description || a.alert_body || '').slice(0, 500),
    }));
  }

  /**
   * Permission group names of this token. Only works if the token may read its own details
   * (API Tokens Read); otherwise returns null and the wizard asks the user to confirm.
   */
  async tokenPermissions(tokenId: string, owner: 'user' | 'account'): Promise<string[] | null> {
    const path = owner === 'user' ? `/user/tokens/${enc(tokenId)}` : `/accounts/${this.accountId}/tokens/${enc(tokenId)}`;
    try {
      const t = await this.get<{ policies?: { effect?: string; permission_groups?: { name: string }[] }[] }>(path);
      return (t.policies ?? []).filter((p) => p.effect !== 'deny').flatMap((p) => (p.permission_groups ?? []).map((g) => g.name));
    } catch {
      return null;
    }
  }

  /** Best effort: "paid" if the account has a paid Workers subscription. Needs Billing Read; null if unknown. */
  async detectPlan(): Promise<'free' | 'paid' | null> {
    try {
      const subs = await this.get<{ rate_plan?: { id?: string; public_name?: string }; price?: number; state?: string }[]>(
        `/accounts/${this.accountId}/subscriptions`,
      );
      const workers = subs.filter((s) => /workers/i.test(`${s.rate_plan?.id ?? ''} ${s.rate_plan?.public_name ?? ''}`));
      return workers.some((s) => (s.price ?? 0) > 0 && s.state !== 'Cancelled') ? 'paid' : 'free';
    } catch {
      return null;
    }
  }

  // ---- Inventory ---------------------------------------------------------

  /** Beta Workers list: subdomain, preview, observability and deploy metadata. */
  async listWorkers(): Promise<ApiWorker[]> {
    const out: ApiWorker[] = [];
    for (let page = 1; page <= 5; page++) {
      const batch = await this.get<ApiWorker[]>(`/accounts/${this.accountId}/workers/workers?page=${page}&per_page=100`);
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  /** Scripts list: compatibility date and flags, handlers, module format, usage model. */
  listScripts(): Promise<ApiScript[]> {
    return this.get<ApiScript[]>(`/accounts/${this.accountId}/workers/scripts`);
  }

  /**
   * Workers Builds: the repository and root directory each Worker is built from. Needs Workers CI
   * Read and a user-owned token; an account-owned token is refused. Called from Settings only,
   * never by a scan. `tags` maps a Worker's tag to its name.
   *
   * The latest builds are asked for 20 Workers at a time. A Worker they do not show (no build in
   * 90 days) has its triggers read instead, one call each, until `maxCalls` is spent. The rest, and
   * those Cloudflare did not answer for, are returned as `unchecked`: nothing is known about them.
   * Only the provider, the repository and the root directory are kept: build commands, token names,
   * commit authors and messages in the same answers are dropped here.
   */
  async buildSources(tags: Map<string, string>, maxCalls = BUILD_SOURCE_CALLS): Promise<{ sources: Map<string, BuildSource>; unchecked: string[] }> {
    const sources = new Map<string, BuildSource>();
    const connected = new Set<string>();
    let used = 0;
    /** `failed`: an outage or a limit, as opposed to an answer. */
    const read = async (path: string): Promise<{ value: unknown; failed: boolean }> => {
      used++;
      try {
        return { value: await this.get<unknown>(path), failed: false };
      } catch (e) {
        // Refused for the whole account: say so. Anything else (an unknown tag, a Worker with no
        // connection) is about that one request only.
        if (buildsRefused(e)) throw e;
        return { value: null, failed: !(e instanceof CfApiError) || e.status >= 500 || e.status === 429 };
      }
    };
    const keep = (value: unknown) => {
      for (const { trigger, path } of findTriggers(value)) {
        // The trigger names its Worker; failing that, the key it was filed under does.
        const tag = typeof trigger.external_script_id === 'string' && tags.has(trigger.external_script_id) ? trigger.external_script_id : path.find((k) => tags.has(k));
        const name = tag ? tags.get(tag) : undefined;
        if (!name || connected.has(name)) continue;
        const source = toBuildSource(trigger);
        if (!source) continue;
        connected.add(name);
        sources.set(name, source);
      }
    };
    const all = [...tags.keys()];
    for (let i = 0; i < all.length && used < maxCalls; i += 20) {
      keep((await read(`/accounts/${this.accountId}/builds/builds/latest?external_script_ids=${all.slice(i, i + 20).map(enc).join(',')}`)).value);
    }
    const unchecked: string[] = [];
    for (const [tag, name] of [...tags].sort((a, b) => a[1].localeCompare(b[1]))) {
      if (connected.has(name)) continue;
      if (used >= maxCalls) {
        unchecked.push(name);
        continue;
      }
      const { value, failed } = await read(`/accounts/${this.accountId}/builds/workers/${enc(tag)}/triggers`);
      if (failed) unchecked.push(name);
      // Asked by tag, so every trigger in the answer belongs to this Worker, whatever it says.
      for (const { trigger } of findTriggers(value)) {
        const source = toBuildSource(trigger);
        if (!source) continue;
        connected.add(name);
        sources.set(name, source);
        break;
      }
    }
    return { sources, unchecked };
  }

  async schedules(script: string): Promise<string[]> {
    const result = await this.get<{ schedules?: { cron: string }[] }>(`/accounts/${this.accountId}/workers/scripts/${enc(script)}/schedules`);
    return (result.schedules ?? []).map((s) => s.cron);
  }

  async scriptSettings(script: string): Promise<ScriptSettings> {
    type Raw = {
      bindings?: Record<string, unknown>[];
      compatibility_flags?: string[];
      tail_consumers?: { service?: string }[] | null;
      limits?: { cpu_ms?: number } | null;
    };
    const r = await this.get<Raw>(`/accounts/${this.accountId}/workers/scripts/${enc(script)}/settings`);
    return {
      bindings: (r.bindings ?? []).map(toBinding),
      compatibility_flags: r.compatibility_flags ?? [],
      tail_consumers: (r.tail_consumers ?? []).map((t) => t.service ?? '').filter(Boolean),
      cpu_ms: typeof r.limits?.cpu_ms === 'number' && r.limits.cpu_ms > 0 ? r.limits.cpu_ms : null,
    };
  }

  async deployments(script: string): Promise<Deployment[]> {
    type Raw = {
      deployments?: { id: string; created_on: string; source?: string; author_email?: string; annotations?: Record<string, string>; versions?: { version_id?: string; percentage?: number }[] }[];
    };
    const r = await this.get<Raw>(`/accounts/${this.accountId}/workers/scripts/${enc(script)}/deployments`);
    return (r.deployments ?? []).map((d) => ({
      id: d.id,
      created_on: d.created_on,
      author: d.author_email ?? null,
      message: d.annotations?.['workers/message'] ?? null,
      source: d.source ?? null,
      versions: (d.versions ?? []).map((v) => ({ id: v.version_id ?? '', percentage: v.percentage ?? 0 })),
    }));
  }

  async workersSubdomain(): Promise<string | null> {
    try {
      return (await this.get<{ subdomain?: string }>(`/accounts/${this.accountId}/workers/subdomain`)).subdomain ?? null;
    } catch {
      return null;
    }
  }

  async customDomains(): Promise<InventoryItem[]> {
    const r = await this.get<{ id: string; hostname: string; service: string; enabled?: boolean; previews_enabled?: boolean }[]>(`/accounts/${this.accountId}/workers/domains`);
    return r.map((d) => ({
      kind: 'domain', id: d.id, name: d.hostname, script: d.service,
      // Only what is unusual: previews on <name>.<hostname>, and a hostname that serves nothing else.
      ...(d.previews_enabled || d.enabled === false ? { extra: { ...(d.previews_enabled ? { previews: true } : {}), ...(d.enabled === false ? { off: true } : {}) } } : {}),
    }));
  }

  /**
   * Spending limits and spending e-mail alerts, for Workers and for Durable Objects (Billing Read).
   * UNVERIFIED on a live account: the shape is from Cloudflare's API schema. `state` can be missing.
   * The address an alert goes to and the policy's name are left out on purpose: nothing needs them.
   */
  async spendPolicies(): Promise<SpendPolicy[]> {
    type R = {
      id: string; product_id: string; action: string; enabled?: boolean; threshold_cents?: number;
      current_state?: { status?: string; balance_cents?: number | null; billing_period_end?: string | null } | null;
    };
    const r = await this.get<R[]>(`/accounts/${this.accountId}/billing/spend-policies`);
    return r.filter((p) => p.enabled !== false && (p.threshold_cents ?? 0) > 0).map((p) => ({
      id: p.id, product: p.product_id, blocks: p.action === 'usage_block', thresholdCents: p.threshold_cents!,
      status: p.current_state?.status ?? 'unavailable', balanceCents: p.current_state?.balance_cents ?? null, periodEnd: p.current_state?.billing_period_end ?? null,
    }));
  }

  /** Indexes D1 suggests from recent queries, the most useful first. Empty when the account switched them off. */
  async d1IndexAdvice(): Promise<D1IndexAdvice[]> {
    type R = {
      recommendations?: { items?: {
        database_id: string; generated_at?: string; priority?: string; suggestions?: { kind?: string; sql?: string }[];
        impacted_queries?: { metrics?: { execution_count?: number; total_rows_read?: number } }[];
      }[] };
    };
    const r = await this.get<R>(`/accounts/${this.accountId}/d1/insights/recommendations?limit=20`);
    const sum = (list: (number | undefined)[]) => list.reduce<number>((n, v) => n + (v ?? 0), 0);
    return (r.recommendations?.items ?? []).flatMap((i) => (i.suggestions ?? []).filter((s) => s.kind === 'index_creation' && s.sql).map((s) => ({
      databaseId: i.database_id, sql: s.sql!, high: i.priority === 'high', at: i.generated_at ?? '',
      rowsRead: sum((i.impacted_queries ?? []).map((q) => q.metrics?.total_rows_read)), runs: sum((i.impacted_queries ?? []).map((q) => q.metrics?.execution_count)),
    })));
  }

  /**
   * Per queue: messages waiting, by the hour over the last hours, and messages deleted in the last day
   * after failing every retry. Checked against a live account on 2026-12-23: the backlog dataset is
   * queueBacklogAdaptiveGroups (Cloudflare's docs also call it queuesBacklogAdaptiveGroups), its ID is
   * queueId, and a queue has rows only for hours in which something happened in it.
   */
  async queueActivity(now: Date): Promise<QueueActivity[]> {
    type R = { viewer: { accounts: {
      backlog: { avg: { messages: number }; dimensions: { queueId: string; datetimeHour: string } }[];
      ended: { count: number; dimensions: { queueId: string; actionType: string; outcome: string } }[];
    }[] } };
    const data = await this.graphql<R>(
      `query($account: string!, $recent: Time!, $day: Time!, $until: Time!) {
        viewer { accounts(filter: { accountTag: $account }) {
          backlog: queueBacklogAdaptiveGroups(limit: ${ROW_LIMIT}, filter: { datetime_geq: $recent, datetime_lt: $until }) {
            avg { messages }
            dimensions { queueId datetimeHour }
          }
          ended: queueMessageOperationsAdaptiveGroups(limit: ${ROW_LIMIT}, filter: { datetime_geq: $day, datetime_lt: $until }) {
            count
            dimensions { queueId actionType outcome }
          }
        } }
      }`,
      { account: this.accountId, recent: new Date(Math.floor(now.getTime() / HOUR) * HOUR - 4 * HOUR).toISOString(), day: new Date(now.getTime() - 24 * HOUR).toISOString(), until: now.toISOString() },
    );
    const acc = data.viewer.accounts[0];
    const out = new Map<string, QueueActivity>();
    const of = (id: string) => out.get(id) ?? out.set(id, { id, waiting: {}, lost: 0 }).get(id)!;
    for (const r of acc?.backlog ?? []) of(r.dimensions.queueId).waiting[r.dimensions.datetimeHour] = r.avg.messages;
    for (const r of acc?.ended ?? []) if (r.dimensions.actionType === 'DeleteMessage' && r.dimensions.outcome === 'fail') of(r.dimensions.queueId).lost += r.count;
    return [...out.values()];
  }

  /** What waits in one queue right now. The hourly rows above say nothing about a queue nobody touches. */
  async queueBacklog(id: string): Promise<{ messages: number; oldest: string | null }> {
    const r = await this.get<{ backlog_count?: number; oldest_message_timestamp_ms?: number }>(`/accounts/${this.accountId}/queues/${enc(id)}/metrics`);
    return { messages: r.backlog_count ?? 0, oldest: r.oldest_message_timestamp_ms ? new Date(r.oldest_message_timestamp_ms).toISOString() : null };
  }

  /** The account's zones, 50 per page. */
  async listZones(maxPages = 5): Promise<{ zones: Zone[]; complete: boolean }> {
    const { items, complete } = await this.list<{ id: string; name: string }>(`/zones?account.id=${enc(this.accountId)}`, 50, maxPages);
    return { zones: items.map((z) => ({ id: z.id, name: z.name })), complete };
  }

  async zoneRoutes(zone: Zone): Promise<InventoryItem[]> {
    const routes = await this.get<{ id: string; pattern: string; script?: string | null }[]>(`/zones/${zone.id}/workers/routes`);
    return routes.map((r) => ({ kind: 'route', id: r.id, name: r.pattern, script: r.script ?? null, extra: { zone: zone.name } }));
  }

  /** Every certificate pack in a zone, whatever its status (SSL and Certificates Read). */
  async certPacks(zone: Zone): Promise<CertPack[]> {
    type R = { id: string; type?: string; status?: string; hosts?: string[]; certificates?: { expires_on?: string }[]; validation_errors?: { message?: string }[] };
    const packs = await this.get<R[]>(`/zones/${zone.id}/ssl/certificate_packs?status=all&per_page=50`);
    return packs.map((p) => {
      const exp = (p.certificates ?? []).map((c) => c.expires_on).filter((x): x is string => !!x).sort()[0] ?? null;
      return { id: p.id, type: p.type ?? '', status: p.status ?? '', hosts: p.hosts ?? [], expiresOn: exp, errors: (p.validation_errors ?? []).map((e) => e.message ?? '').filter(Boolean) };
    });
  }

  /** CNAME records that point at workers.dev or pages.dev (DNS Read). */
  async cnameTargets(zone: Zone): Promise<DnsTarget[]> {
    const records = await this.get<{ id: string; name: string; content?: string }[]>(`/zones/${zone.id}/dns_records?type=CNAME&per_page=1000`);
    return records
      .map((r) => ({ id: r.id, name: r.name, target: (r.content ?? '').toLowerCase().replace(/\.$/, '') }))
      .filter((r) => r.target.endsWith('.workers.dev') || r.target.endsWith('.pages.dev'));
  }

  /** Pages projects with their latest deployment (Pages Read), ten per call. */
  async pagesProjects(maxPages = 10): Promise<{ projects: PagesProject[]; complete: boolean }> {
    type R = {
      name: string; subdomain?: string; domains?: string[]; production_script_name?: string; uses_functions?: boolean;
      latest_deployment?: { id: string; created_on: string; environment?: string; latest_stage?: { name?: string; status?: string }; deployment_trigger?: { metadata?: { branch?: string } } } | null;
    };
    const { items, complete } = await this.list<R>(`/accounts/${this.accountId}/pages/projects`, PAGES_PER_PAGE, maxPages);
    const projects = items.map((p) => ({
      name: p.name,
      subdomain: p.subdomain ?? null,
      domains: p.domains ?? [],
      productionScript: p.production_script_name ?? null,
      usesFunctions: p.uses_functions === true,
      latest: p.latest_deployment
        ? {
            id: p.latest_deployment.id,
            createdOn: p.latest_deployment.created_on,
            status: p.latest_deployment.latest_stage?.status ?? '',
            stage: p.latest_deployment.latest_stage?.name ?? '',
            environment: p.latest_deployment.environment ?? '',
            branch: p.latest_deployment.deployment_trigger?.metadata?.branch ?? null,
          }
        : null,
    }));
    return { projects, complete };
  }

  /** Audit Logs v2 since a time, oldest first, without "view" actions. Returns a cursor when there is more. */
  async auditLogs(since: Date, until: Date, cursor?: string): Promise<{ events: AuditEvent[]; cursor: string | null }> {
    type R = {
      id: string;
      action?: { type?: string; description?: string; result?: string; time?: string };
      actor?: { email?: string; token_name?: string; type?: string };
      resource?: { product?: string; type?: string; id?: string };
    };
    const q = `since=${enc(since.toISOString())}&before=${enc(until.toISOString())}&direction=asc&limit=200&action_type.not=view${cursor ? `&cursor=${enc(cursor)}` : ''}`;
    const r = await this.getPaged<R[]>(`/accounts/${this.accountId}/logs/audit?${q}`);
    return {
      events: (r.result ?? []).map((e) => ({
        id: e.id,
        at: e.action?.time ?? '',
        actor: e.actor?.email ?? e.actor?.token_name ?? e.actor?.type ?? null,
        action: (e.action?.type ?? '').toLowerCase(),
        description: e.action?.description ?? null,
        product: e.resource?.product ?? null,
        resourceType: e.resource?.type ?? null,
        resourceId: e.resource?.id ?? null,
        result: e.action?.result ?? null,
      })).filter((e) => e.at),
      cursor: (r.result ?? []).length && r.info?.cursor ? r.info.cursor : null,
    };
  }

  /**
   * Top D1 queries by rows read over 24 hours (d1QueriesAdaptiveGroups). The dataset is in the
   * docs; the field names follow the D1 insights output and are read defensively.
   */
  async d1TopQueries(now: Date): Promise<D1Query[]> {
    const query = `query($account: string!, $since: Time!, $until: Time!) {
      viewer { accounts(filter: { accountTag: $account }) {
        d1QueriesAdaptiveGroups(limit: 10, filter: { datetime_geq: $since, datetime_lt: $until }, orderBy: [sum_rowsRead_DESC]) {
          count
          dimensions { query databaseId }
          sum { rowsRead rowsReturned }
        }
      } }
    }`;
    type R = { viewer: { accounts: { d1QueriesAdaptiveGroups: { count: number; dimensions: { query: string; databaseId: string }; sum: { rowsRead: number; rowsReturned: number } }[] }[] } };
    const data = await this.graphql<R>(query, this.window(new Date(now.getTime() - 86_400_000), now));
    return (data.viewer.accounts[0]?.d1QueriesAdaptiveGroups ?? []).map((r) => ({
      databaseId: r.dimensions.databaseId, query: r.dimensions.query ?? '', rowsRead: r.sum.rowsRead ?? 0, rowsReturned: r.sum.rowsReturned ?? 0, runs: r.count ?? 0,
    }));
  }

  /** Buckets come with a cursor, not with page numbers, and only 20 at a time unless asked for more. */
  private async bucketsIn(jurisdiction: string | null): Promise<{ items: { name: string }[]; complete: boolean }> {
    const items: { name: string }[] = [];
    let cursor = '';
    for (let page = 1; page <= STORAGE_PAGES; page++) {
      const { result, info } = await this.getPaged<{ buckets?: { name: string }[] }>(`/accounts/${this.accountId}/r2/buckets?per_page=1000${cursor && `&cursor=${enc(cursor)}`}`, jurisdiction ? { 'cf-r2-jurisdiction': jurisdiction } : undefined);
      items.push(...(result.buckets ?? []));
      const next = info?.cursor ?? '';
      if (!next || next === cursor || !result.buckets?.length) return { items, complete: true };
      cursor = next;
    }
    return { items, complete: false };
  }

  /**
   * Every bucket. The plain list leaves out those in a jurisdiction, which are asked for one
   * jurisdiction at a time: always the EU, and the others when `known` says the account uses them.
   * A known one that cannot be read fails the whole list, so its buckets are not taken for deleted.
   */
  private async buckets(known: ReadonlySet<string>): Promise<{ items: { id: string; name: string }[]; complete: boolean }> {
    const lists = await Promise.all([null, ...new Set(['eu', ...known])].map(async (j) => {
      const r = await this.bucketsIn(j).catch((e) => {
        if (!j || known.has(j)) throw e;
        return { items: [], complete: true };
      });
      return { complete: r.complete, items: r.items.map((b) => ({ id: bucketId(b.name, j), name: b.name })) };
    }));
    return { items: lists.flatMap((l) => l.items), complete: lists.every((l) => l.complete) };
  }

  /**
   * Every storage list. `partial` names those longer than this reads: what is missing there still
   * exists. `jurisdictions` are those the account is known to hold R2 buckets in.
   */
  async storage(jurisdictions: ReadonlySet<string> = new Set()): Promise<{ items: InventoryItem[]; failed: string[]; partial: string[] }> {
    const items: InventoryItem[] = [];
    const failed: string[] = [];
    const partial: string[] = [];
    const a = `/accounts/${this.accountId}`;
    const tries: [string, () => Promise<{ items: InventoryItem[]; complete: boolean }>][] = [
      ['KV', async () => {
        const r = await this.list<{ id: string; title: string }>(`${a}/storage/kv/namespaces`, 1000, STORAGE_PAGES);
        return { ...r, items: r.items.map((n) => ({ kind: 'kv', id: n.id, name: n.title, script: null })) };
      }],
      ['D1', async () => {
        const r = await this.list<{ uuid: string; name: string }>(`${a}/d1/database`, 1000, STORAGE_PAGES);
        return { ...r, items: r.items.map((d) => ({ kind: 'd1', id: d.uuid, name: d.name, script: null })) };
      }],
      ['R2', async () => {
        const r = await this.buckets(jurisdictions);
        return { ...r, items: r.items.map((b) => ({ kind: 'r2', ...b, script: null })) };
      }],
      ['Queues', async () => {
        // Queues are used without a binding too: by a consumer Worker, or as another queue's dead-letter queue.
        type Q = { queue_id: string; queue_name: string; producers?: unknown[]; producers_total_count?: number; consumers?: { dead_letter_queue?: string }[]; consumers_total_count?: number; settings?: { message_retention_period?: number } };
        const { items: queues, complete } = await this.list<Q>(`${a}/queues`, 100, STORAGE_PAGES);
        const deadLetter = new Set(queues.flatMap((q) => (q.consumers ?? []).map((c) => c.dead_letter_queue).filter(Boolean)));
        return { complete, items: queues.map((q) => ({
          kind: 'queues' as const, id: q.queue_id, name: q.queue_name, script: null,
          extra: {
            inUse: Math.max(q.producers?.length ?? 0, q.producers_total_count ?? 0) > 0
              || Math.max(q.consumers?.length ?? 0, q.consumers_total_count ?? 0) > 0
              || deadLetter.has(q.queue_name),
            ...(deadLetter.has(q.queue_name) ? { deadLetter: true } : {}),
            ...(Math.max(q.consumers?.length ?? 0, q.consumers_total_count ?? 0) > 0 ? { consumed: true } : {}),
            ...(q.settings?.message_retention_period ? { retention: q.settings.message_retention_period } : {}),
          },
        })) };
      }],
    ];
    const read = await Promise.all(tries.map(([, run]) => run().catch(() => null)));
    tries.forEach(([label], i) => {
      const r = read[i];
      if (!r) return void failed.push(label);
      items.push(...r.items);
      if (!r.complete) partial.push(label);
    });
    return { items, failed, partial };
  }

  /**
   * Access applications that gate traffic: to hostnames, or since August 2026 to a Worker, its
   * previews or every Worker, which have no hostname. `names` maps a Worker's id to its name.
   */
  async accessApps(names: Map<string, string> = new Map()): Promise<InventoryItem[]> {
    type App = {
      id: string; name: string; type?: string; domain?: string; self_hosted_domains?: string[];
      destinations?: { type?: string; uri?: string; worker_id?: string; overrides?: { path_pattern?: string; behavior?: string }[] }[]; policies?: AccessPolicy[];
    };
    const apps: App[] = [];
    for (let page = 1; page <= ACCESS_PAGES; page++) {
      const r = await this.getPaged<App[]>(`/accounts/${this.accountId}/access/apps?per_page=${ACCESS_PAGE}${page > 1 ? `&page=${page}` : ''}`);
      apps.push(...r.result);
      const pages = r.info?.total_pages ?? 1;
      if (page >= pages) break;
      // Part of the list would make protected Workers look public.
      if (page === ACCESS_PAGES) throw new CfApiError(`${pages} pages of Access applications are more than Ambersight reads`, 0);
    }
    // Only self-hosted applications gate traffic to a hostname; bookmarks, SaaS and launcher apps do not.
    const gating = new Set(['self_hosted', 'ssh', 'vnc', 'rdp']);
    return apps.filter((app) => !app.type || gating.has(app.type)).map((app) => {
      const dest = app.destinations ?? [];
      type Dest = (typeof dest)[number];
      const everyone = opensToEveryone(app.policies);
      // A destination can also be made public on its own, next to others that stay protected.
      const isOpen = (d: Dest) => everyone || Boolean(d.overrides?.some((o) => o.behavior === 'public' && o.path_pattern === '/*'));
      const bare = (uri: string) => uri.replace(/^https?:\/\//, '').replace(/\/\*?$/, '').toLowerCase();
      const openHosts = new Set(dest.filter((d) => d.uri && isOpen(d)).map((d) => bare(d.uri!)));
      // The older fields repeat the hostnames of the destinations, without their overrides.
      const hosts = [...new Set([app.domain, ...(app.self_hosted_domains ?? []), ...dest.map((d) => d.uri)].filter((h): h is string => Boolean(h)))];
      const targets = (open: boolean): AccessTargets => {
        const mine = dest.filter((d) => isOpen(d) === open);
        const named = (type: string) => mine.filter((d) => d.type === type).map((d) => names.get(d.worker_id ?? '') ?? '').filter(Boolean);
        return {
          domains: hosts.filter((h) => (everyone || openHosts.has(bare(h))) === open),
          workers: named('worker'),
          previewWorkers: named('preview_worker'),
          allWorkers: mine.some((d) => d.type === 'all_workers'),
          allPreviews: mine.some((d) => d.type === 'all_preview_workers'),
        };
      };
      return { kind: 'access' as const, id: app.id, name: app.name, script: null, extra: { ...targets(false), open: targets(true) } satisfies AccessApp };
    });
  }

  // ---- Analytics ---------------------------------------------------------

  /**
   * Requests, errors, subrequests, CPU per Worker per hour, all Workers in one query.
   * `withCpuSum` asks for total CPU time; pass false if the account's schema rejects that field.
   */
  async hourlyMetrics(since: Date, until: Date, withCpuSum = true): Promise<HourlyRow[]> {
    const query = `query($account: string!, $since: Time!, $until: Time!) {
      viewer { accounts(filter: { accountTag: $account }) {
        ${HOURLY_FIELDS('workersInvocationsAdaptive', withCpuSum)}
      } }
    }`;
    return (await this.inFull('Requests', since, until, async (from, to) => {
      const data = await this.graphql<{ viewer: { accounts: Record<string, InvocationRow[]>[] } }>(query, this.window(from, to));
      const rows = data.viewer.accounts[0]?.workersInvocationsAdaptive ?? [];
      return { value: readHourly(rows), rows: rows.length };
    })).flat();
  }

  /** Invocations that hit the CPU, memory or resource limit, per Worker per hour. */
  async exceededByHour(since: Date, until: Date): Promise<ExceededRow[]> {
    const query = `query($account: string!, $since: Time!, $until: Time!) {
      viewer { accounts(filter: { accountTag: $account }) {
        ${EXCEEDED_FIELDS('workersInvocationsAdaptive')}
      } }
    }`;
    return (await this.inFull('Limit outcomes', since, until, async (from, to) => {
      const data = await this.graphql<{ viewer: { accounts: Record<string, ExceededGql[]>[] } }>(query, this.window(from, to));
      const rows = data.viewer.accounts[0]?.workersInvocationsAdaptive ?? [];
      return { value: readExceeded(rows), rows: rows.length };
    })).flat();
  }

  /**
   * hourlyMetrics and exceededByHour in one request (two aliased fields): one subrequest instead
   * of two on every scan. Throws when the account rejects the combined query; callers fall back.
   */
  async invocations(since: Date, until: Date, withCpuSum = true, extras = false): Promise<{ hourly: HourlyRow[]; exceeded: ExceededRow[] }> {
    const query = `query($account: string!, $since: Time!, $until: Time!) {
      viewer { accounts(filter: { accountTag: $account }) {
        ${HOURLY_FIELDS('totals: workersInvocationsAdaptive', withCpuSum, extras)}
        ${EXCEEDED_FIELDS('limits: workersInvocationsAdaptive')}
      } }
    }`;
    const parts = await this.inFull('Requests', since, until, async (from, to) => {
      const data = await this.graphql<{ viewer: { accounts: Record<string, unknown[]>[] } }>(query, this.window(from, to));
      const acc = data.viewer.accounts[0] ?? {};
      if (!Array.isArray(acc.totals) || !Array.isArray(acc.limits)) throw new CfApiError('Combined invocations query returned no data', 200);
      return {
        value: { hourly: readHourly(acc.totals as InvocationRow[]), exceeded: readExceeded(acc.limits as ExceededGql[]) },
        rows: Math.max(acc.totals.length, acc.limits.length),
      };
    });
    return { hourly: parts.flatMap((p) => p.hourly), exceeded: parts.flatMap((p) => p.exceeded) };
  }

  /**
   * Scheduled (cron) invocations. EXPERIMENTAL: availability and field names of this dataset
   * on the Free plan are an open question in the PRD; callers must tolerate failure.
   */
  async cronRuns(since: Date, until: Date, withCpu = true): Promise<CronRunRow[]> {
    const query = `query($account: string!, $since: Time!, $until: Time!) {
      viewer { accounts(filter: { accountTag: $account }) {
        workersInvocationsScheduled(limit: ${CRON_RUNS_LIMIT}, filter: { datetime_geq: $since, datetime_lt: $until }) {
          scriptName
          status
          datetime${withCpu ? '\n          cpuTimeUs' : ''}
        }
      } }
    }`;
    type R = { viewer: { accounts: { workersInvocationsScheduled: { scriptName: string; status: string; datetime: string; cpuTimeUs?: number }[] }[] } };
    const data = await this.graphql<R>(query, this.window(since, until));
    const rows = data.viewer.accounts[0]?.workersInvocationsScheduled ?? [];
    if (rows.length >= CRON_RUNS_LIMIT) throw new CronRunsTruncated(CRON_RUNS_LIMIT);
    return bucketCronRuns(rows);
  }

  /**
   * Storage and Durable Object operations per resource per hour, plus the quota usage the same
   * rows carry. Each kind is tried in its richer form first (D1 rows, KV operations by type) and
   * falls back to the plain count; `simple` lists kinds whose richer form the account rejected.
   * With `merge`, every kind goes into one request (aliased fields), one subrequest instead of up
   * to five; if the account rejects that, the kinds are read one by one as before. Each kind has its
   * own start: one that could not be read last time goes further back.
   * `failed` are the kinds not read; `refused` those of them the account does not have at all.
   * `intervals` says per kind and hour how rough the answer is (see estimates.ts). Cloudflare does not
   * document that field: on a live account on 2026-12-26, all kinds had it but R2. `unsaid` are the kinds that
   * refused a query with it, and `silent` those that did before, which are asked without.
   */
  async resourceOps(
    since: Date | ((kind: ResourceOps['kind']) => Date), until: Date, kinds: ResourceOps['kind'][], simple: Set<string> = new Set(), merge = false, silent: Set<string> = new Set(),
  ): Promise<{ rows: ResourceOps[]; failed: string[]; refused: string[]; downgraded: string[]; unsaid: string[]; intervals: Record<string, Record<string, number>>; merged: boolean | null }> {
    const rows: ResourceOps[] = [];
    const failed: string[] = [];
    const refused: string[] = [];
    const downgraded: string[] = [];
    const unsaid: string[] = [];
    const intervals: Record<string, Record<string, number>> = {};
    /** The rows of an answer by resource and hour, with the roughest interval of each hour set down. */
    const take = (kind: ResourceOps['kind'], spec: OpsSpec, idDim: string, data: OpsRow[]) => {
      const hours = (intervals[kind] ??= {});
      for (const r of data) {
        const n = r.avg?.sampleInterval;
        if (n != null) hours[r.dimensions.datetimeHour] = Math.max(hours[r.dimensions.datetimeHour] ?? 1, n);
      }
      return mergeOps(kind, spec, idDim, data);
    };
    const from = typeof since === 'function' ? since : () => since;
    const field = (kind: ResourceOps['kind'], spec: OpsSpec, exact: boolean, alias?: string) => `${alias ? `${alias}: ` : ''}${spec.dataset}(limit: ${ROW_LIMIT}, filter: { datetime_geq: $since_${kind}, datetime_lt: $until }) {
            dimensions { ${spec.dims} }
            ${spec.fields}${exact ? '\n            avg { sampleInterval }' : ''}
          }`;
    const ask = (starts: [ResourceOps['kind'], Date][], to: Date, body: string) => this.graphql<{ viewer: { accounts: Record<string, OpsRow[]>[] } }>(
      `query($account: string!, ${starts.map(([k]) => `$since_${k}: Time!, `).join('')}$until: Time!) {
        viewer { accounts(filter: { accountTag: $account }) {
          ${body}
        } }
      }`,
      { account: this.accountId, ...Object.fromEntries(starts.map(([k, d]) => [`since_${k}`, d.toISOString()])), until: to.toISOString() },
    );
    const specOf = (kind: ResourceOps['kind']) => {
      const sp = OPS_SPECS[kind];
      return sp.rich && !simple.has(kind) ? { spec: sp.rich, idDim: sp.idDim } : { spec: sp.plain, idDim: sp.plain.dims.split(' ')[0] };
    };
    let merged: boolean | null = null;
    let alone = kinds;
    if (merge && kinds.length > 1) {
      try {
        const data = await ask(kinds.map((k) => [k, from(k)]), until, kinds.map((k) => field(k, specOf(k).spec, !silent.has(k), `ops_${k}`)).join('\n          '));
        const acc = data.viewer.accounts[0] ?? {};
        for (const k of kinds) {
          const { spec, idDim } = specOf(k);
          if ((acc[`ops_${k}`] ?? []).length < ROW_LIMIT) rows.push(...take(k, spec, idDim, acc[`ops_${k}`] ?? []));
        }
        merged = true;
        // One that was cut off is read again on its own, in as many parts as it takes.
        alone = kinds.filter((k) => (acc[`ops_${k}`] ?? []).length >= ROW_LIMIT);
      } catch (e) {
        // Read one by one below. After an outage the next scan combines them again.
        merged = isTransient(e) ? null : false;
      }
    }
    for (const kind of alone) {
      const sp = OPS_SPECS[kind];
      const run = async (spec: OpsSpec, idDim: string, exact: boolean) => {
        const parts = await this.inFull(`${kind.toUpperCase()} operations`, from(kind), until, async (a, b) => {
          const data = await ask([[kind, a]], b, field(kind, spec, exact));
          const got = data.viewer.accounts[0]?.[spec.dataset] ?? [];
          return { value: take(kind, spec, idDim, got), rows: got.length };
        });
        rows.push(...parts.flat());
      };
      /**
       * One form of the query, once more without the interval when that is what was refused. A refusal
       * that does not say why costs no request here: the next form, or the next day, goes without it.
       */
      const attempt = async (spec: OpsSpec, idDim: string) => {
        if (silent.has(kind) || unsaid.includes(kind)) return run(spec, idDim, false);
        try {
          await run(spec, idDim, true);
        } catch (e) {
          if (isTransient(e)) throw e;
          unsaid.push(kind);
          // R2 has no averages at all, so there it is `unknown field "avg"`.
          if (!/\b(avg|sampleInterval)\b/.test((e as Error).message)) throw e;
          await run(spec, idDim, false);
        }
      };
      try {
        if (sp.rich && !simple.has(kind)) {
          try {
            await attempt(sp.rich, sp.idDim);
            continue;
          } catch (e) {
            // The plain form has no rows read or written: after an outage it would store their hours
            // without them. The next scan reads this window again instead.
            if (isTransient(e)) throw e;
            downgraded.push(kind);
          }
        }
        await attempt(sp.plain, sp.plain.dims.split(' ')[0]);
      } catch (e) {
        failed.push(kind);
        if (!isTransient(e)) refused.push(kind);
      }
    }
    return { rows, failed, refused, downgraded, unsaid, intervals, merged };
  }

  /**
   * Durable Object duration (GB-seconds) and, with `rows`, SQLite rows read and written, per hour.
   * UNVERIFIED: the dataset is documented but not these fields, which follow what other projects
   * read from it and compared with their bill. The caller tolerates failure and drops `rows` first.
   */
  async doUsage(since: Date, until: Date, rows = true): Promise<QuotaRow[]> {
    const query = `query($account: string!, $since: Time!, $until: Time!) {
      viewer { accounts(filter: { accountTag: $account }) {
        durableObjectsPeriodicGroups(limit: 10000, filter: { datetime_geq: $since, datetime_lt: $until }) {
          sum { duration${rows ? ' rowsRead rowsWritten' : ''} }
          dimensions { datetimeHour }
        }
      } }
    }`;
    type R = { viewer: { accounts: { durableObjectsPeriodicGroups: { sum: { duration?: number; rowsRead?: number; rowsWritten?: number }; dimensions: { datetimeHour: string } }[] }[] } };
    const data = await this.graphql<R>(query, this.window(since, until));
    return (data.viewer.accounts[0]?.durableObjectsPeriodicGroups ?? []).flatMap((r) => ([
      ['do.duration', r.sum.duration], ['do.rowsRead', r.sum.rowsRead], ['do.rowsWritten', r.sum.rowsWritten],
    ] as const).filter(([, v]) => v).map(([metric, v]) => ({ metric, hour: r.dimensions.datetimeHour, value: v! })));
  }

  /** Workflow steps started per hour (workflowsAdaptiveGroups, eventType STEP_START). */
  async workflowSteps(since: Date, until: Date): Promise<QuotaRow[]> {
    const query = `query($account: string!, $since: Time!, $until: Time!) {
      viewer { accounts(filter: { accountTag: $account }) {
        workflowsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $since, datetime_lt: $until, eventType: "STEP_START" }) {
          count
          dimensions { datetimeHour }
        }
      } }
    }`;
    type R = { viewer: { accounts: { workflowsAdaptiveGroups: { count: number; dimensions: { datetimeHour: string } }[] }[] } };
    const data = await this.graphql<R>(query, this.window(since, until));
    return (data.viewer.accounts[0]?.workflowsAdaptiveGroups ?? []).map((r) => ({ metric: 'workflows.steps', hour: r.dimensions.datetimeHour, value: r.count }));
  }

  /**
   * Workers AI neurons per hour. UNVERIFIED: the dataset and field are not in Cloudflare's docs;
   * this follows the naming of the other adaptive datasets and the caller tolerates failure.
   */
  async aiNeurons(since: Date, until: Date): Promise<QuotaRow[]> {
    const query = `query($account: string!, $since: Time!, $until: Time!) {
      viewer { accounts(filter: { accountTag: $account }) {
        aiInferenceAdaptiveGroups(limit: 10000, filter: { datetime_geq: $since, datetime_lt: $until }) {
          sum { totalNeurons }
          dimensions { datetimeHour }
        }
      } }
    }`;
    type R = { viewer: { accounts: { aiInferenceAdaptiveGroups: { sum: { totalNeurons: number }; dimensions: { datetimeHour: string } }[] }[] } };
    const data = await this.graphql<R>(query, this.window(since, until));
    return (data.viewer.accounts[0]?.aiInferenceAdaptiveGroups ?? []).map((r) => ({ metric: 'ai.neurons', hour: r.dimensions.datetimeHour, value: r.sum.totalNeurons }));
  }

  /**
   * Current storage per D1 database, KV namespace and R2 bucket, and the Durable Object total.
   * With `merge`, all kinds go into one request; if the account rejects that, one per kind.
   */
  async storageSizes(kinds: StorageKind[], now: Date, merge = false): Promise<{ sizes: StorageSize[]; failed: StorageKind[]; merged: boolean | null }> {
    const day = new Date(now.getTime() - 2 * 86_400_000).toISOString().slice(0, 10);
    const since = new Date(now.getTime() - 86_400_000).toISOString();
    type Row = { dimensions?: Record<string, string>; max: Record<string, number> };
    const specs: Record<StorageKind, { dataset: string; filter: string; dims: string; fields: string; read: (r: Row) => StorageSize }> = {
      d1: { dataset: 'd1StorageAdaptiveGroups', filter: `date_geq: "${day}"`, dims: 'dimensions { databaseId }', fields: 'max { databaseSizeBytes }',
        read: (r) => ({ kind: 'd1', id: r.dimensions!.databaseId, bytes: r.max.databaseSizeBytes ?? 0 }) },
      kv: { dataset: 'kvStorageAdaptiveGroups', filter: `date_geq: "${day}"`, dims: 'dimensions { namespaceId }', fields: 'max { byteCount keyCount }',
        read: (r) => ({ kind: 'kv', id: r.dimensions!.namespaceId, bytes: r.max.byteCount ?? 0, objects: r.max.keyCount }) },
      r2: { dataset: 'r2StorageAdaptiveGroups', filter: `datetime_geq: "${since}"`, dims: 'dimensions { bucketName }', fields: 'max { payloadSize metadataSize objectCount }',
        read: (r) => ({ kind: 'r2', id: r.dimensions!.bucketName, bytes: (r.max.payloadSize ?? 0) + (r.max.metadataSize ?? 0), objects: r.max.objectCount }) },
      do: { dataset: 'durableObjectsStorageGroups', filter: `date_geq: "${day}"`, dims: '', fields: 'max { storedBytes }',
        read: (r) => ({ kind: 'do', id: '*', bytes: r.max.storedBytes ?? 0 }) },
    };
    const field = (kind: StorageKind, alias?: string) => {
      const sp = specs[kind];
      return `${alias ? `${alias}: ` : ''}${sp.dataset}(limit: 10000, filter: { ${sp.filter} }) { ${sp.dims} ${sp.fields} }`;
    };
    const wrap = (body: string) => `query($account: string!) {
        viewer { accounts(filter: { accountTag: $account }) {
          ${body}
        } }
      }`;
    // Several rows per resource (one per day): keep the largest.
    const largest = (kind: StorageKind, rows: Row[]) => {
      const best = new Map<string, StorageSize>();
      for (const r of rows) {
        const v = specs[kind].read(r);
        if (!best.has(v.id) || best.get(v.id)!.bytes < v.bytes) best.set(v.id, v);
      }
      return [...best.values()];
    };
    const sizes: StorageSize[] = [];
    const failed: StorageKind[] = [];
    let merged: boolean | null = null;
    if (merge && kinds.length > 1) {
      try {
        const data = await this.graphql<{ viewer: { accounts: Record<string, Row[]>[] } }>(wrap(kinds.map((k) => field(k, `size_${k}`)).join('\n          ')), { account: this.accountId });
        const acc = data.viewer.accounts[0] ?? {};
        for (const k of kinds) sizes.push(...largest(k, acc[`size_${k}`] ?? []));
        return { sizes, failed, merged: true };
      } catch {
        merged = false;
      }
    }
    for (const kind of kinds) {
      try {
        const data = await this.graphql<{ viewer: { accounts: Record<string, Row[]>[] } }>(wrap(field(kind)), { account: this.accountId });
        sizes.push(...largest(kind, data.viewer.accounts[0]?.[specs[kind].dataset] ?? []));
      } catch {
        failed.push(kind);
      }
    }
    return { sizes, failed, merged };
  }

}

type OpsRow = { dimensions: Record<string, string>; sum?: Record<string, number>; count?: number; avg?: { sampleInterval?: number } };
type OpsSpec = { dataset: string; dims: string; fields: string; read: (r: OpsRow) => { ops: number; metrics?: ResourceOps['metrics']; split?: OpsSplit; used?: number } };
const opsSum = (r: OpsRow, k: string) => r.sum?.[k] ?? 0;
const KV_ACTIONS: Record<string, [QuotaMetric, keyof OpsSplit]> = {
  read: ['kv.read', 'reads'], write: ['kv.write', 'writes'], delete: ['kv.delete', 'deletes'], list: ['kv.list', 'lists'],
};
/**
 * R2 operations that look at a bucket and not at what is in it. A deploy sends HeadBucket for every
 * bucket a Worker binds, and the dashboard reads the settings of the one it shows: nobody used it then.
 * By pattern, because Cloudflare's list of operations lacks some that a live account had, such as
 * GetBucketSippyConfiguration and ReportUsageSummary (it has UsageSummary).
 */
const R2_LOOKS = /^(HeadBucket|ListBuckets|(Report)?UsageSummary|GetBucket\w*)$/;
const OPS_SPECS: Record<ResourceOps['kind'], { rich?: OpsSpec; plain: OpsSpec; idDim: string }> = {
  d1: {
    idDim: 'databaseId',
    rich: { dataset: 'd1AnalyticsAdaptiveGroups', dims: 'databaseId datetimeHour', fields: 'sum { readQueries writeQueries rowsRead rowsWritten }',
      read: (r) => ({
        ops: opsSum(r, 'readQueries') + opsSum(r, 'writeQueries'),
        metrics: { 'd1.rowsRead': opsSum(r, 'rowsRead'), 'd1.rowsWritten': opsSum(r, 'rowsWritten') },
        split: { rowsRead: opsSum(r, 'rowsRead'), rowsWritten: opsSum(r, 'rowsWritten'), reads: opsSum(r, 'readQueries'), writes: opsSum(r, 'writeQueries') },
      }) },
    plain: { dataset: 'd1AnalyticsAdaptiveGroups', dims: 'databaseId datetimeHour', fields: 'sum { readQueries writeQueries }',
      read: (r) => ({ ops: opsSum(r, 'readQueries') + opsSum(r, 'writeQueries'), split: { reads: opsSum(r, 'readQueries'), writes: opsSum(r, 'writeQueries') } }) },
  },
  kv: {
    idDim: 'namespaceId',
    rich: { dataset: 'kvOperationsAdaptiveGroups', dims: 'namespaceId datetimeHour actionType', fields: 'sum { requests }',
      read: (r) => {
        const a = KV_ACTIONS[r.dimensions.actionType];
        const n = opsSum(r, 'requests');
        return { ops: n, metrics: a ? { [a[0]]: n } : {}, split: a ? { [a[1]]: n } : {} };
      } },
    plain: { dataset: 'kvOperationsAdaptiveGroups', dims: 'namespaceId datetimeHour', fields: 'sum { requests }', read: (r) => ({ ops: opsSum(r, 'requests') }) },
  },
  r2: {
    idDim: 'bucketName',
    rich: { dataset: 'r2OperationsAdaptiveGroups', dims: 'bucketName datetimeHour actionType', fields: 'sum { requests }',
      read: (r) => ({ ops: opsSum(r, 'requests'), used: R2_LOOKS.test(r.dimensions.actionType) ? 0 : opsSum(r, 'requests') }) },
    plain: { dataset: 'r2OperationsAdaptiveGroups', dims: 'bucketName datetimeHour', fields: 'sum { requests }', read: (r) => ({ ops: opsSum(r, 'requests') }) },
  },
  do: {
    idDim: 'scriptName',
    plain: { dataset: 'durableObjectsInvocationsAdaptiveGroups', dims: 'scriptName datetimeHour', fields: 'sum { requests }',
      read: (r) => ({ ops: opsSum(r, 'requests'), metrics: { 'do.requests': opsSum(r, 'requests') } }) },
  },
  queues: {
    idDim: 'queueId',
    // Checked against a live account on 2026-12-23: the docs' table says queueID, which the API refuses.
    rich: { dataset: 'queueMessageOperationsAdaptiveGroups', dims: 'queueId datetimeHour', fields: 'sum { billableOperations }',
      read: (r) => ({ ops: opsSum(r, 'billableOperations'), metrics: { 'queues.ops': opsSum(r, 'billableOperations') } }) },
    plain: { dataset: 'queueMessageOperationsAdaptiveGroups', dims: 'queueId datetimeHour', fields: 'count', read: (r) => ({ ops: r.count ?? 0, metrics: { 'queues.ops': r.count ?? 0 } }) },
  },
};

/** One row per resource and hour: KV and R2 come back once per action type and are added up here. */
function mergeOps(kind: ResourceOps['kind'], spec: OpsSpec, idDim: string, data: OpsRow[]): ResourceOps[] {
  const merged = new Map<string, ResourceOps>();
  for (const r of data) {
    const resource = r.dimensions[idDim];
    const key = `${resource}|${r.dimensions.datetimeHour}`;
    const v = spec.read(r);
    const row = merged.get(key) ?? { kind, resource, hour: r.dimensions.datetimeHour, ops: 0, metrics: {} };
    row.ops += v.ops;
    if (v.used != null) row.used = (row.used ?? 0) + v.used;
    for (const [m, n] of Object.entries(v.metrics ?? {})) row.metrics![m as QuotaMetric] = (row.metrics![m as QuotaMetric] ?? 0) + (n ?? 0);
    if (v.split) {
      row.split ??= {};
      for (const [k, n] of Object.entries(v.split)) row.split[k as keyof OpsSplit] = (row.split[k as keyof OpsSplit] ?? 0) + (n ?? 0);
    }
    merged.set(key, row);
  }
  return [...merged.values()];
}

type InvocationRow = {
  dimensions: { scriptName: string; datetimeHour: string };
  sum: { requests: number; errors: number; subrequests: number; cpuTimeUs?: number };
  quantiles: { cpuTimeP99: number | null; cpuTimeP50?: number | null; wallTimeP50?: number | null; wallTimeP99?: number | null };
};
type ExceededGql = { dimensions: { scriptName: string; datetimeHour: string; status?: string }; sum: { requests: number } };

const HOURLY_FIELDS = (field: string, withCpuSum: boolean, extras = false) => `${field}(limit: ${ROW_LIMIT}, filter: { datetime_geq: $since, datetime_lt: $until }) {
          dimensions { scriptName datetimeHour }
          sum { requests errors subrequests${withCpuSum ? ' cpuTimeUs' : ''} }
          quantiles { cpuTimeP99${extras ? ' cpuTimeP50 wallTimeP50 wallTimeP99' : ''} }
        }`;

const EXCEEDED_FIELDS = (field: string) => `${field}(limit: ${ROW_LIMIT}, filter: {
          datetime_geq: $since, datetime_lt: $until,
          status_in: ["exceededCpu", "exceededMemory", "exceededResources"]
        }) {
          dimensions { scriptName datetimeHour status }
          sum { requests }
        }`;

function readHourly(rows: InvocationRow[]): HourlyRow[] {
  return rows.map((r) => ({
    script: r.dimensions.scriptName,
    hour: r.dimensions.datetimeHour,
    requests: r.sum.requests,
    errors: r.sum.errors,
    subrequests: r.sum.subrequests,
    // cpuTime is reported in microseconds.
    cpuP99: r.quantiles.cpuTimeP99 == null ? null : r.quantiles.cpuTimeP99 / 1000,
    cpuTimeUs: r.sum.cpuTimeUs ?? null,
    // Quantiles are reported in microseconds.
    ...('cpuTimeP50' in r.quantiles ? {
      cpuP50: r.quantiles.cpuTimeP50 == null ? null : r.quantiles.cpuTimeP50 / 1000,
      wallP50: r.quantiles.wallTimeP50 == null ? null : r.quantiles.wallTimeP50 / 1000,
      wallP99: r.quantiles.wallTimeP99 == null ? null : r.quantiles.wallTimeP99 / 1000,
    } : {}),
  }));
}

/** One row per Worker and hour, with the CPU and memory hits split out of the total. */
export function readExceeded(rows: ExceededGql[]): ExceededRow[] {
  const out = new Map<string, ExceededRow>();
  for (const r of rows) {
    const key = `${r.dimensions.scriptName}|${r.dimensions.datetimeHour}`;
    const row = out.get(key) ?? { script: r.dimensions.scriptName, hour: r.dimensions.datetimeHour, count: 0, cpu: 0, memory: 0 };
    row.count += r.sum.requests;
    if (r.dimensions.status === 'exceededCpu') row.cpu += r.sum.requests;
    if (r.dimensions.status === 'exceededMemory') row.memory += r.sum.requests;
    out.set(key, row);
  }
  return [...out.values()];
}

export function bucketCronRuns(rows: { scriptName: string; status: string; datetime: string; cpuTimeUs?: number }[]): CronRunRow[] {
  const buckets = new Map<string, CronRunRow>();
  for (const r of rows) {
    const hour = `${r.datetime.slice(0, 13)}:00:00Z`;
    const key = `${r.scriptName}|${hour}`;
    const row = buckets.get(key) ?? { script: r.scriptName, hour, runs: 0, failures: 0, cpuMaxMs: null };
    row.runs++;
    if (r.status !== 'success') row.failures++;
    if (r.cpuTimeUs != null) row.cpuMaxMs = Math.max(row.cpuMaxMs ?? 0, r.cpuTimeUs / 1000);
    buckets.set(key, row);
  }
  return [...buckets.values()];
}

export function toBinding(b: Record<string, unknown>): Binding {
  const type = String(b.type ?? '');
  const name = String(b.name ?? '');
  const target =
    type === 'kv_namespace' ? b.namespace_id
    : type === 'd1' ? (b.id ?? b.database_id)
    : type === 'r2_bucket' ? b.bucket_name
    : type === 'queue' ? (b.queue_name ?? b.queue)
    : type === 'service' ? b.service
    : type === 'durable_object_namespace' ? (b.script_name ?? undefined)
    : undefined;
  if (!target) return { type, name };
  return { type, name, target: String(target), ...(type === 'r2_bucket' ? { jurisdiction: String(b.jurisdiction || 'default') } : {}) };
}
