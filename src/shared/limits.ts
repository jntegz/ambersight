// Cloudflare free-plan limits and Workers Paid list prices that Ambersight measures against.
// Limits checked against the cloudflare-docs source (src/content/docs and partials) on 2026-11-10,
// prices and the daily AI allocation against the published pages on 2026-12-23.
// `verified: false` marks a number or dataset that could not be confirmed there; those are read
// defensively and shown as estimates.
// SPDX-License-Identifier: AGPL-3.0-only

/** Usage Ambersight totals per account per hour (table quota_hourly). */
export type QuotaMetric =
  | 'workers.requests' | 'workers.cpuMs'
  | 'd1.rowsRead' | 'd1.rowsWritten'
  | 'kv.read' | 'kv.write' | 'kv.delete' | 'kv.list'
  | 'do.requests' | 'do.duration' | 'do.rowsRead' | 'do.rowsWritten' | 'queues.ops' | 'workflows.steps' | 'ai.neurons';

export interface DailyQuota {
  metric: QuotaMetric;
  /** Short slug for the finding code, e.g. "kv-writes". */
  slug: string;
  label: string;
  limit: number;
  /** What happens past the limit on the Free plan. */
  exceeded: string;
  docs: string;
  verified: boolean;
}

const D = 'https://developers.cloudflare.com';

/** Free-plan limits that reset at 00:00 UTC. Workers requests are handled by the original budget check. */
export const FREE_DAILY: DailyQuota[] = [
  { metric: 'd1.rowsRead', slug: 'd1-rows-read', label: 'D1 rows read', limit: 5_000_000, exceeded: 'D1 queries fail until 00:00 UTC.', docs: `${D}/d1/platform/pricing/`, verified: true },
  { metric: 'd1.rowsWritten', slug: 'd1-rows-written', label: 'D1 rows written', limit: 100_000, exceeded: 'D1 queries fail until 00:00 UTC.', docs: `${D}/d1/platform/pricing/`, verified: true },
  { metric: 'kv.read', slug: 'kv-reads', label: 'KV reads', limit: 100_000, exceeded: 'KV reads fail until 00:00 UTC.', docs: `${D}/kv/platform/limits/`, verified: true },
  { metric: 'kv.write', slug: 'kv-writes', label: 'KV writes', limit: 1_000, exceeded: 'KV writes fail until 00:00 UTC.', docs: `${D}/kv/platform/limits/`, verified: true },
  { metric: 'kv.delete', slug: 'kv-deletes', label: 'KV deletes', limit: 1_000, exceeded: 'KV deletes fail until 00:00 UTC.', docs: `${D}/kv/platform/pricing/`, verified: true },
  { metric: 'kv.list', slug: 'kv-lists', label: 'KV list requests', limit: 1_000, exceeded: 'KV list requests fail until 00:00 UTC.', docs: `${D}/kv/platform/pricing/`, verified: true },
  { metric: 'do.requests', slug: 'do-requests', label: 'Durable Object requests', limit: 100_000, exceeded: 'Durable Object requests fail until 00:00 UTC.', docs: `${D}/durable-objects/platform/pricing/`, verified: true },
  // The limits are documented; the dataset's fields are not (see CfClient.doUsage).
  { metric: 'do.duration', slug: 'do-duration', label: 'Durable Object duration (GB-s)', limit: 13_000, exceeded: 'Durable Objects fail until 00:00 UTC.', docs: `${D}/durable-objects/platform/pricing/`, verified: false },
  { metric: 'do.rowsRead', slug: 'do-rows-read', label: 'Durable Object rows read', limit: 5_000_000, exceeded: 'Durable Object storage reads fail until 00:00 UTC.', docs: `${D}/durable-objects/platform/pricing/`, verified: false },
  { metric: 'do.rowsWritten', slug: 'do-rows-written', label: 'Durable Object rows written', limit: 100_000, exceeded: 'Durable Object storage writes fail until 00:00 UTC.', docs: `${D}/durable-objects/platform/pricing/`, verified: false },
  { metric: 'queues.ops', slug: 'queue-ops', label: 'Queue operations', limit: 10_000, exceeded: 'Queue operations fail until 00:00 UTC.', docs: `${D}/queues/platform/pricing/`, verified: true },
  { metric: 'workflows.steps', slug: 'workflow-steps', label: 'Workflow steps', limit: 3_000, exceeded: 'New Workflow steps fail until 00:00 UTC.', docs: `${D}/workflows/reference/pricing/`, verified: true },
  // Same allocation on Workers Paid, where usage past it is billed.
  { metric: 'ai.neurons', slug: 'ai-neurons', label: 'Workers AI neurons', limit: 10_000, exceeded: 'Workers AI requests fail until 00:00 UTC.', docs: `${D}/workers-ai/platform/pricing/`, verified: true },
];

export const FREE_DAILY_REQUESTS = 100_000;

/** How many the plan allows per account. null = far more than anyone needs to hear about. Paid accounts can ask for more Workers. */
export const ACCOUNT_LIMITS: Record<'free' | 'paid', { workers: number; d1: number | null }> = {
  free: { workers: 100, d1: 10 },
  paid: { workers: 500, d1: null },
};

export type StorageKind = 'd1' | 'kv' | 'r2' | 'do';

/** Storage caps. `perResource` is per database; `account` is the account total. null = no cap. */
export const STORAGE_LIMITS: Record<'free' | 'paid', Record<StorageKind, { perResource: number | null; account: number | null; billed: boolean }>> = {
  free: {
    d1: { perResource: 500e6, account: 5e9, billed: false },
    kv: { perResource: null, account: 1e9, billed: false },
    // R2 past 10 GB-month is billed, not blocked.
    r2: { perResource: null, account: 10e9, billed: true },
    do: { perResource: null, account: 5e9, billed: false },
  },
  paid: {
    d1: { perResource: 10e9, account: 1e12, billed: false },
    kv: { perResource: null, account: null, billed: true },
    r2: { perResource: null, account: null, billed: true },
    do: { perResource: null, account: null, billed: true },
  },
};

/** Workers Logs and traces from 1 December 2026 (observability/pricing). */
export const LOGS = {
  freeGbPerDay: 0.5,
  paidIncludedGbPerCycle: 50,
  paidPerGb: 0.25,
  /** Kept for seven days, so a day's volume counts as 7 / 30 of a GB-month per GB. */
  retentionDays: 7,
  paidIncludedStorageGb: 10,
  paidStoragePerGb: 0.10,
  /** Not documented: an average Workers Logs event with default attributes. Used for estimates only. */
  bytesPerEventEstimate: 1_500,
  docs: `${D}/observability/pricing/`,
};

export interface PriceItem {
  metric: QuotaMetric;
  label: string;
  /** Included per month. */
  included: number;
  perUnit: number;
  /** Free each day instead: a quiet day does not make up for a busy one. */
  freePerDay?: number;
  /** What is past the included amount is billed in whole steps of this size. */
  step?: number;
}

export interface StoragePrice {
  label: string;
  includedGb: number;
  perGb: number;
  /** Announced changes, oldest first. */
  later?: { from: string; perGb: number }[];
}

/** Workers Paid list prices: included per month, then USD per unit. */
export const PRICES = {
  asOf: '2026-12-23',
  base: 5,
  items: [
    { metric: 'workers.requests', label: 'Workers requests', included: 10e6, perUnit: 0.30 / 1e6 },
    { metric: 'workers.cpuMs', label: 'Workers CPU time', included: 30e6, perUnit: 0.02 / 1e6 },
    { metric: 'd1.rowsRead', label: 'D1 rows read', included: 25e9, perUnit: 0.001 / 1e6 },
    { metric: 'd1.rowsWritten', label: 'D1 rows written', included: 50e6, perUnit: 1.0 / 1e6 },
    { metric: 'kv.read', label: 'KV reads', included: 10e6, perUnit: 0.5 / 1e6 },
    { metric: 'kv.write', label: 'KV writes', included: 1e6, perUnit: 5.0 / 1e6 },
    { metric: 'kv.delete', label: 'KV deletes', included: 1e6, perUnit: 5.0 / 1e6 },
    { metric: 'kv.list', label: 'KV lists', included: 1e6, perUnit: 5.0 / 1e6 },
    // Durable Objects are the one product whose usage is rounded up to the next million before it is billed.
    { metric: 'do.requests', label: 'Durable Object requests', included: 1e6, perUnit: 0.15 / 1e6, step: 1e6 },
    // Billed for 128 MB per object while it is active, or idle but unable to hibernate.
    { metric: 'do.duration', label: 'Durable Object duration', included: 400_000, perUnit: 12.5 / 1e6, step: 1e6 },
    { metric: 'do.rowsRead', label: 'Durable Object rows read', included: 25e9, perUnit: 0.001 / 1e6, step: 1e6 },
    { metric: 'do.rowsWritten', label: 'Durable Object rows written', included: 50e6, perUnit: 1.0 / 1e6, step: 1e6 },
    { metric: 'queues.ops', label: 'Queue operations', included: 1e6, perUnit: 0.40 / 1e6 },
    { metric: 'workflows.steps', label: 'Workflow steps', included: 500_000, perUnit: 0.80 / 100_000 },
    // 10,000 neurons are free on Paid too, each day until 00:00 UTC.
    { metric: 'ai.neurons', label: 'Workers AI', included: 0, perUnit: 0.011 / 1_000, freePerDay: 10_000 },
  ] satisfies PriceItem[] as PriceItem[],
  /** Storage, USD per GB-month after the included amount. */
  storage: {
    d1: { label: 'D1 storage', includedGb: 5, perGb: 0.75 },
    kv: { label: 'KV storage', includedGb: 1, perGb: 0.5 },
    // The new price comes on 15 March 2027 for an existing subscription, and already on 1 January
    // for one started since. Which of the two an account has is not known here: the later date is used.
    r2: { label: 'R2 storage', includedGb: 10, perGb: 0.015, later: [{ from: '2027-03-15', perGb: 0.0185 }] },
    do: { label: 'Durable Object storage', includedGb: 5, perGb: 0.2 },
  } satisfies Record<StorageKind, StoragePrice> as Record<StorageKind, StoragePrice>,
  docs: `${D}/workers/platform/pricing/`,
};

/** USD per GB-month past the included amount, on a day. */
export function storagePrice(kind: StorageKind, on: Date): number {
  const p = PRICES.storage[kind];
  return p.later?.filter((l) => Date.parse(l.from) <= on.getTime()).at(-1)?.perGb ?? p.perGb;
}

/** USD per unit for a metric at list price, ignoring the included amount. */
export function unitPrice(metric: QuotaMetric): number {
  return PRICES.items.find((p) => p.metric === metric)?.perUnit ?? 0;
}

/** "120 MB", rounded so a finding is not rewritten for every byte that changes. */
export function fmtBytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    i++;
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : Number(n.toPrecision(2))} ${units[i]}`;
}
