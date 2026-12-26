// Types shared by the Worker and the Svelte UI.
// SPDX-License-Identifier: AGPL-3.0-only

import type { DatabasePlace } from './dbRegion';

export type Severity = 'critical' | 'warning' | 'info';
export type ModuleId =
  | 'budget' | 'errors' | 'runaway' | 'cron' | 'usage'
  | 'deprecation' | 'exposure' | 'zombies' | 'timeline' | 'health'
  | 'pages' | 'security' | 'drift' | 'deploys' | 'packages';

export interface Finding {
  id: string;
  script: string; // "*" = whole account
  module: ModuleId;
  severity: Severity;
  code: string;
  message: string;
  evidence: Record<string, number | string>;
  action: string;
  docsUrl?: string;
  firstSeen?: string;
  status?: 'open' | 'acknowledged' | 'snoozed' | 'resolved';
}

export interface WorkerSummary {
  name: string;
  score: number;
  requests24h: number;
  errors24h: number;
  spark: number[]; // requests per day, last 7 days, oldest first
  deployedOn: string | null;
  handlers: string[];
  groups: string[];
  /** Public URLs: routes, custom domains, workers.dev. */
  entryPoints: string[];
  topFinding: Finding | null;
  latestFindingAt: string | null;
}

export interface BudgetStatus {
  plan: 'free' | 'paid';
  limit: number;
  usedToday: number;
  share: number; // 0..1
  projectedLimitAt: string | null; // ISO time the limit is projected to be hit today
  warnAt: number;
  criticalAt: number;
}

export interface QuotaStatus {
  metric: string;
  label: string;
  used: number;
  limit: number;
  share: number;
  projectedLimitAt: string | null;
}

export interface StorageStatus {
  kind: 'd1' | 'kv' | 'r2' | 'do';
  /** Database, namespace or bucket name, or "All <product>" for an account total. */
  label: string;
  bytes: number;
  /** The cap it is measured against; null when there is none. */
  limit: number | null;
  share: number | null;
}

export interface CostEstimate {
  monthToDate: number;
  forecast: number;
  /** Forecast by product, largest first. */
  breakdown: { label: string; amount: number }[];
  /** Workers by list-price cost over the last 7 days, scaled to a month. */
  topWorkers: { name: string; amount: number }[];
  /** Ambersight started tracking this account after the month began, so the start is extrapolated. */
  partialMonth: boolean;
  pricesAsOf: string;
  /** The account has Durable Objects, and some or all of this month's duration could not be read: the estimate is too low. */
  doDurationMissing?: boolean;
  /** The monthly budget set for this account, if any. */
  budget?: number | null;
}

export interface PagesSummary {
  name: string;
  subdomain: string | null;
  domains: string[];
  latest: { createdOn: string; status: string; stage: string; environment: string; branch: string | null } | null;
  /** Pages Functions requests in the last 24 hours (they share the Workers daily budget). */
  requests24h: number;
}

export interface Overview {
  /** The account shown; null before setup. */
  account: { id: string; label: string; plan: 'free' | 'paid' } | null;
  /** How many accounts this install watches. The account switcher appears above 1. */
  accountCount: number;
  /** Scans that failed in a row for this account, and the last error. */
  scanHealth: { failures: number; lastError: string | null; lastAttemptAt: string | null };
  lastScanAt: string | null;
  setupDone: boolean;
  update: { current: string; latest: string; url: string } | null;
  totals: { workers: number; needAttention: number; requestsToday: number; errorsToday: number };
  budget: BudgetStatus | null;
  /** The other free daily limits with usage today (Free plan only). */
  quotas: QuotaStatus[];
  /** Storage against its caps, largest share first. */
  storage: StorageStatus[];
  /** Estimated bill (Workers Paid only, when the cost module is on). */
  cost: CostEstimate | null;
  /** Pages projects, when the Pages module is on and the token can read them. */
  pages: PagesSummary[];
  /** Optional bindings present on this install. */
  features: { queue: boolean; ai: boolean; turnstile: boolean; github: boolean };
  findings: Finding[];
  /** What removing unused storage would free, and housekeeping resolved in the last 7 days. */
  housekeeping: {
    frees: { kind: 'd1' | 'kv' | 'r2' | 'do'; bytes: number; share: number | null }[];
    /** Estimated monthly storage cost saved; null without the cost estimate. */
    monthlySaving: number | null;
    resolvedThisWeek: number;
  };
  workers: WorkerSummary[];
  groups: string[];
}

/** One row of the "All accounts" view. */
export interface AccountSummary {
  id: string;
  label: string;
  plan: 'free' | 'paid';
  workers: number;
  findings: Record<Severity, number>;
  requestsToday: number;
  errorsToday: number;
  /** Share of the free daily request limit; null on Workers Paid. */
  budgetShare: number | null;
  lastScanAt: string | null;
  scanFailures: number;
  lastError: string | null;
}

export interface TimelineEntry {
  /**
   * deploy: a Worker deployment. cf-alert: a notification Cloudflare sent to the account.
   * audit: an audit log entry. pages: a Pages project's latest deploy. incident: a Cloudflare status incident.
   */
  kind: 'deploy' | 'cf-alert' | 'audit' | 'pages' | 'incident';
  script: string;
  id: string;
  createdOn: string;
  author: string | null;
  /** This install does not record who makes changes (Settings › General). */
  authorNotRecorded?: true;
  /** The oldest deploy listed, when there were more in the period than one answer holds. */
  moreBefore?: true;
  message: string | null;
  source: string | null;
  groups: string[];
  /** Finding codes whose problem started within the correlation window after this deploy. */
  correlated: string[];
}

export interface SetupStatus {
  tokenActive: boolean;
  tokenError: string | null;
  accountId: string | null;
  accountName: string | null;
  detectedPlan: 'free' | 'paid' | null;
  /** null = the token cannot read its own permissions, so scopes could not be checked. */
  writeScopes: string[] | null;
  readScopes: string[] | null;
  /** Read permissions Ambersight has no use for. */
  extraScopes: string[];
  /**
   * `to` is everyone DIGEST_TO allows; `operators` are the ones who get alerts and all-account mail.
   * `systemAlertUndelivered` is the UTC day a "scans are failing" alert last found no operator, while that is still so.
   */
  email: { configured: boolean; from: string | null; to: string[]; operators: string[]; systemAlertUndelivered: string | null };
  webhook: { configured: boolean; kind: string | null };
  setupDone: boolean;
  passphraseFromSettings: boolean;
  /** The ADMIN_PASSPHRASE secret is in use and easy to guess; the wizard asks for a better one. */
  passphraseWeak: boolean;
  /** Passkeys registered. Any at all turns passphrase sign-in off. */
  passkeys: number;
  /** Every account the token can see (up to 20); the wizard offers a choice when there are several. */
  accounts: { id: string; name: string }[];
  /** Accounts already watched (chosen at setup or pinned). */
  watched: string[];
  /** CF_ACCOUNT_ID is set, so the accounts cannot be chosen in the UI. */
  accountPinned: boolean;
  /** This request came through Cloudflare Access. Display only: never used to grant access. */
  behindAccess: boolean;
  /** GITHUB_REPO_ALLOWLIST as configured; null when the Packages check may read any mapped repository. */
  githubRepoAllowlist: string[] | null;
  /** Why the last digest went out without its Workers AI summary, while that summary is on and the model unchanged. */
  aiSummaryProblem: string | null;
  /** Where the database runs, seen from this request; null when D1 does not say. Never stored. */
  database: DatabasePlace | null;
}

/** Settings › Security: recent security-relevant changes made from the dashboard, newest first. */
export interface AdminLogView {
  events: {
    id: number;
    at: string;
    action: string;
    target: string;
    /** A pseudonymous handle of the session, such as "session 1a2b3c4d". */
    actor: string;
    count: number;
    /** null: no notice due. Otherwise pending, sent, none (no channel configured) or failed. */
    notice: string | null;
  }[];
  retentionDays: number;
  maxEvents: number;
}

export interface SelfCostDay {
  day: string;
  cronRuns: number;
  apiRequests: number;
  subrequests: number;
  rowsRead: number;
  rowsWritten: number;
}

export interface SelfCost {
  days: SelfCostDay[];
  lastScan: { at: string | null; subrequests: number; durationMs: number; warnings: string[] };
  allowances: { requestsPerDay: number; subrequestsPerRun: number; rowsWrittenPerDay: number; rowsReadPerDay: number };
}

/** A finding in the inbox: any status, with its history counters. */
export interface FindingListItem extends Finding {
  lastSeen: string;
  /** When it was last acknowledged, snoozed or reopened. */
  statusAt: string | null;
  snoozeUntil: string | null;
  reopenCount: number;
}

/** One change in a finding's life. */
export interface FindingEvent {
  at: string;
  kind: 'opened' | 'reopened' | 'escalated' | 'eased' | 'resolved' | 'acknowledged' | 'snoozed' | 'restored' | 'alerted';
  severity: Severity | null;
}

export const SEVERITY_WEIGHT: Record<Severity, number> = { critical: 10, warning: 3, info: 1 };

/** How far a locked package version is behind the latest release on npm. */
export type Gap = 'major' | 'minor' | 'patch' | 'none' | 'unknown';

/** Qualitative severity reported by an OSV security advisory. */
export type AdvisorySeverity = 'critical' | 'high' | 'moderate' | 'low' | 'unknown';

export interface PackageAdvisory {
  id: string;
  severity: AdvisorySeverity;
  summary: string | null;
  /** The lowest version that fixes it for the locked version; null when there is none or it is not known. */
  fixed: string | null;
  /** Set while its details are still to be read: the severity and the fix are not known yet. */
  unread?: true;
  /** With `unread`: how often OSV.dev did not answer about it. */
  tries?: number;
}

export interface PackageItem {
  name: string;
  locked: string;
  latest: string | null;
  gap: Gap;
  dev: boolean;
  /** False for a package whose last lockfile read did not show it coming from the public npm registry. */
  compared: boolean;
  /** Present when known security advisories apply to this locked version (opt-in OSV check). */
  advisories?: PackageAdvisory[];
}

export interface WorkerPackages {
  repo: string;
  dir: string | null;
  workspace?: string | null;
  lockfile?: 'npm' | 'pnpm' | 'yarn' | 'bun';
  checkedAt: string | null;
  error: string | null;
  packages: PackageItem[];
}

/** The Resources page: every KV namespace, D1 database, R2 bucket and queue, and who uses it. */
export interface ResourcesView {
  /** False until the first inventory refresh and every Worker's bindings are in. */
  ready: boolean;
  /** Workers whose bindings Cloudflare did not give when Ambersight asked. The others that are missing were not asked for yet. */
  unreadWorkers?: string[];
  /** Days without operations after which bound storage counts as idle. */
  windowDays: number;
  resources: {
    kind: 'kv' | 'd1' | 'r2' | 'queues';
    id: string;
    name: string;
    /** R2 only: the jurisdiction the bucket is in ("eu"). Another bucket can have the same name outside it. */
    jurisdiction?: string;
    boundBy: string[];
    /** Used without a binding: a queue consumer or a dead-letter queue. */
    inUse: boolean;
    lastActiveHour: string | null;
    /** quiet: no operations in windowDays. unknown: this kind's operations are not read, or not for that long yet. */
    activity: 'recent' | 'earlier' | 'quiet' | 'unknown';
    bytes: number | null;
    objects: number | null;
    status: 'in-use' | 'idle' | 'unbound' | 'outside';
  }[];
}

/** The Packages page (optional check). */
export interface PackagesView {
  enabled: boolean;
  github: boolean;
  osvEnabled?: boolean;
  /** In-scope Workers in this account that have no repository mapping yet. */
  unmappedWorkers?: string[];
  workers: ({ name: string } & WorkerPackages)[];
}

/** The Git repository Cloudflare (Workers Builds) builds a Worker from. */
export interface BuildSource {
  /** "github" is the only provider the Packages check can read. */
  provider: string;
  /** "owner/name" for GitHub; empty for any other provider. */
  repo: string;
  /** The build's root directory inside the repository, such as "sites/shop"; empty for the repository root. */
  rootDir: string;
}

/** What Settings asks before it suggests a repository for a Worker. Never stored. */
export interface BuildSourcesView {
  /** False when Cloudflare refused the read: the token lacks Workers CI Read, or is account-owned. */
  available: boolean;
  /** Why not, in a sentence. Only with `available: false`. */
  reason?: string;
  /** Worker name to its connected repository. A Worker without a connection is absent. */
  sources: Record<string, BuildSource>;
  /** Workers nothing is known about: this request did not get to them, or Cloudflare did not answer. */
  unchecked: string[];
}

/** Where the lockfile of one build root lives, from the file names GitHub lists. Never stored. */
export interface RepoLayout {
  /** False when no supported lockfile was found in the folder or in the repository root. */
  found: boolean;
  lockfile?: 'npm' | 'pnpm' | 'yarn' | 'bun';
  /** Set when the folder has its own lockfile. */
  dir?: string;
  /** Set when the lockfile is in the repository root and the folder is one of its workspaces. */
  workspace?: string;
  error?: string;
}

/** Time ranges the charts offer. 24h and 7d are drawn by hour, the others by day. */
export type Range = '24h' | '7d' | '30d' | '90d' | '365d';
export const RANGES: Range[] = ['24h', '7d', '30d', '90d', '365d'];

/** One bucket (hour or UTC day) of Worker metrics. */
export interface MetricPoint {
  /** ISO hour ("2026-11-09T11:00:00Z") or day ("2026-11-09"). */
  t: string;
  requests: number;
  errors: number;
  subrequests: number;
  /** Total CPU time, microseconds. */
  cpuTimeUs: number;
  /** Highest hourly CPU p99 in the bucket, ms; null without data. */
  cpuP99: number | null;
  /** Median CPU time and wall time (hourly medians weighted by requests), and the highest wall-time p99, ms. */
  cpuP50: number | null;
  wallP50: number | null;
  wallP99: number | null;
  /** Invocations that hit a limit, and of those the CPU and memory limits. */
  exceeded: number;
  exceededCpu: number;
  exceededMemory: number;
}

export type MetricTotals = Omit<MetricPoint, 't'>;

/** Fleet analytics for one account and range (the Analytics page). */
export interface AnalyticsView {
  range: Range;
  granularity: 'hour' | 'day';
  from: string;
  to: string;
  /** The first day any history exists for this account; charts say so instead of drawing a flat line. */
  historyStart: string | null;
  plan: 'free' | 'paid';
  series: MetricPoint[];
  totals: MetricTotals;
  /** The same length of time just before `from`. */
  previous: MetricTotals;
  workers: { name: string; groups: string[]; totals: MetricTotals; previous: MetricTotals; spark: number[] }[];
  /** Daily usage per quota metric, with the daily free limit where there is one. */
  quotas: { metric: string; label: string; limit: number | null; days: { day: string; value: number; peakHour: string | null }[] }[];
  /** Workers Paid: usage at list price per day, and the bill per calendar month. Null on Free. */
  cost: {
    days: { day: string; amount: number }[];
    months: { month: string; amount: number; partial: boolean }[];
    perWorker: { name: string; amount: number; perMillion: number | null }[];
    pricesAsOf: string;
    /** As in CostEstimate: this month's amounts are too low. */
    doDurationMissing?: boolean;
  } | null;
  /** Storage per resource: size now, growth per day and when it reaches its cap at that pace. */
  storage: {
    kind: 'd1' | 'kv' | 'r2' | 'do';
    id: string;
    label: string;
    bytes: number;
    growthPerDay: number | null;
    limit: number | null;
    capDate: string | null;
    days: { day: string; bytes: number }[];
  }[];
  reliability: {
    /** Findings opened and resolved per day. */
    days: { day: string; opened: number; resolved: number }[];
    /** Median hours from open to resolve, per severity, for findings resolved in the range. */
    mttrHours: Record<Severity, number | null>;
    /** Per check: how often it fired and what people did with it. */
    checks: { check: string; opened: number; alerted: number; acknowledged: number; snoozed: number; resolved: number; medianOpenHours: number | null; reopened: number }[];
  };
  deploys: { day: string; count: number; followedByFinding: number }[];
}

/** Everything about one Worker (the Worker page). */
export interface WorkerDetail {
  name: string;
  exists: boolean;
  range: Range;
  granularity: 'hour' | 'day';
  from: string;
  to: string;
  historyStart: string | null;
  groups: string[];
  handlers: string[];
  deployedOn: string | null;
  createdOn: string | null;
  compatibilityDate: string | null;
  usageModel: string | null;
  workersDev: boolean | null;
  previewsEnabled: boolean | null;
  logsEnabled: boolean | null;
  entryPoints: string[];
  bindings: { type: string; name: string; target?: string; jurisdiction?: string }[] | null;
  crons: string[];
  series: MetricPoint[];
  totals: MetricTotals;
  previous: MetricTotals;
  cron: { t: string; runs: number; failures: number; cpuMaxMs: number | null }[];
  deploys: { id: string; createdOn: string; author: string | null; message: string | null; source: string | null; correlated: string[] }[];
  /** False when this install does not record who makes changes (Settings › General). */
  recordsAttribution: boolean;
  /** Before and after each deploy in the range: 24 hours either side. */
  deployImpact: { id: string; createdOn: string; before: MetricTotals; after: MetricTotals; /** How many of those 24 hours the stored data covers. */ hoursBefore: number; hoursAfter: number }[];
  findings: FindingListItem[];
  changes: { at: string; kind: string; detail: string | null }[];
  /** List price of this Worker's requests and CPU time in the range, before included usage. Paid only. */
  cost: { amount: number; perMillion: number | null } | null;
  /** Direct npm dependencies of this Worker when the Packages check is on and it is mapped to a repository. */
  packages?: WorkerPackages | null;
}

/** "Since your last visit" on the overview. */
export interface SinceView {
  since: string;
  opened: number;
  escalated: number;
  resolved: number;
  /** The most serious changes, at most 8. */
  items: { at: string; kind: 'opened' | 'reopened' | 'escalated' | 'resolved'; severity: Severity | null; script: string | null; message: string | null }[];
}
