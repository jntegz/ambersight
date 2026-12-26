// Estimated Workers Paid bill: month to date, a month-end forecast, and the Workers that cost most.
// List prices from shared/limits.ts. An estimate only: billing cycles may not start on the 1st.
// Not counted: R2 operations, logs, Workflows storage, the request units of key-value backed Durable
// Objects, and products outside Workers. Durable Object duration and rows count when the account returns them.
// Incoming WebSocket messages count in full although 20 are billed as one request. Storage is
// billed on the month's average rather than today's size.
// SPDX-License-Identifier: AGPL-3.0-only

import { PRICES, storagePrice, unitPrice, type QuotaMetric, type StorageKind } from '../shared/limits';
import type { CostEstimate, Finding } from '../shared/types';

const GB = 1e9;

const FREE_PER_DAY = new Map(PRICES.items.filter((p) => p.freePerDay).map((p) => [p.metric, p.freePerDay!]));

/**
 * GROUP BY for a month of usage, after `metric`: one row per metric, but one per day for a metric with
 * a daily free allocation, which monthUsage() then takes off each day. `day` is SQL for the row's day.
 */
export const perBilledPeriod = (day: string) => `CASE WHEN metric IN (${[...FREE_PER_DAY.keys()].map((m) => `'${m}'`).join(', ')}) THEN ${day} END`;

/** What a month's rows, grouped as above, come to per metric: the part that can cost something. */
export function monthUsage(rows: { metric: QuotaMetric; v: number }[]): Partial<Record<QuotaMetric, number>> {
  const out: Partial<Record<QuotaMetric, number>> = {};
  for (const r of rows) out[r.metric] = (out[r.metric] ?? 0) + Math.max(0, r.v - (FREE_PER_DAY.get(r.metric) ?? 0));
  return out;
}

/** USD for one month of usage at the list prices of a day, after the included amounts and the $5 base. */
export function monthlyCost(
  usage: Partial<Record<QuotaMetric, number>>, storage: Partial<Record<StorageKind, number>>, on = new Date(),
): { total: number; items: { label: string; amount: number }[] } {
  const items: { label: string; amount: number }[] = [{ label: 'Workers Paid subscription', amount: PRICES.base }];
  for (const p of PRICES.items) {
    const over = Math.max(0, (usage[p.metric] ?? 0) - p.included);
    if (over > 0) items.push({ label: p.label, amount: (p.step ? Math.ceil(over / p.step) * p.step : over) * p.perUnit });
  }
  for (const [kind, p] of Object.entries(PRICES.storage) as [StorageKind, (typeof PRICES.storage)[StorageKind]][]) {
    const over = Math.max(0, (storage[kind] ?? 0) / GB - p.includedGb);
    if (over > 0) items.push({ label: p.label, amount: over * storagePrice(kind, on) });
  }
  return { total: items.reduce((n, i) => n + i.amount, 0), items };
}

export function estimate(
  now: Date,
  monthToDate: Partial<Record<QuotaMetric, number>>,
  storage: Partial<Record<StorageKind, number>>,
  workers: { name: string; requests: number; cpuMs: number }[],
  /** The first hour of usage history this month; a scan that started mid-month cannot see the days before. */
  trackedSince: string | null,
): CostEstimate {
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  const from = Math.max(start, trackedSince ? new Date(trackedSince).getTime() : start);
  const elapsed = Math.max(1, now.getTime() - from);
  const scale = (end - from) / elapsed;
  const mtd = monthlyCost(monthToDate, storage, now);
  const projected: Partial<Record<QuotaMetric, number>> = {};
  for (const [m, v] of Object.entries(monthToDate) as [QuotaMetric, number][]) projected[m] = v * scale;
  const forecast = monthlyCost(projected, storage, now);
  // Per Worker, last 7 days scaled to 30, at list price before included usage.
  const top = workers
    .map((w) => ({ name: w.name, amount: ((w.requests * unitPrice('workers.requests') + w.cpuMs * unitPrice('workers.cpuMs')) * 30) / 7 }))
    .filter((w) => w.amount >= 0.01)
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 5);
  return {
    monthToDate: round(mtd.total),
    forecast: round(forecast.total),
    breakdown: forecast.items.map((i) => ({ label: i.label, amount: round(i.amount) })).sort((a, b) => b.amount - a.amount),
    topWorkers: top.map((w) => ({ ...w, amount: round(w.amount) })),
    partialMonth: from > start,
    pricesAsOf: PRICES.asOf,
  };
}

const round = (n: number) => Math.round(n * 100) / 100;
/** Usage history needed before the month-end forecast can raise a budget finding. */
const FORECAST_AFTER_MS = 3 * 86_400_000;

/**
 * Workers Paid budget: a warning when the month-end forecast passes the budget or the month so far
 * reaches 80% of it, critical once the month so far passes it. It is checked after every scan, so
 * it comes within the hour.
 */
export function budgetFinding(
  now: Date, monthToDate: Partial<Record<QuotaMetric, number>>, storage: Partial<Record<StorageKind, number>>, trackedSince: string | null, budgetUsd: number,
): Finding | null {
  const e = estimate(now, monthToDate, storage, [], trackedSince);
  const share = e.monthToDate / budgetUsd;
  // A forecast from the first hours of a month (or of tracking) multiplies them by up to 720:
  // it is only trusted after 3 days. What has already been spent counts from the first hour.
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const tracked = now.getTime() - Math.max(monthStart, trackedSince ? Date.parse(trackedSince) : monthStart);
  const forecastOver = tracked >= FORECAST_AFTER_MS && e.forecast >= budgetUsd;
  if (share < 0.8 && !forecastOver) return null;
  const severity = share >= 1 ? 'critical' : 'warning';
  // Whole dollars and 5% steps: the message is part of what makes a finding "changed", and a
  // finding rewritten on every scan costs D1 writes all month.
  const usd = (n: number) => `$${Math.floor(n).toLocaleString('en-US')}`;
  const message = share >= 1
    ? `The estimated bill this month is ${usd(e.monthToDate)}, past the budget of ${usd(budgetUsd)}.`
    : share >= 0.8
      ? `The estimated bill this month is ${usd(e.monthToDate)}, ${Math.floor(share * 20) * 5}% of the budget of ${usd(budgetUsd)}.`
      : `At this pace the bill reaches about ${usd(e.forecast)} this month, above the budget of ${usd(budgetUsd)}.`;
  return {
    id: 'budget:*:monthly-budget', module: 'budget', script: '*', code: 'monthly-budget', severity, message,
    // Rounded to whole dollars so the finding is not rewritten on every scan.
    evidence: { monthToDate: usd(e.monthToDate), ...(tracked >= FORECAST_AFTER_MS ? { forecast: usd(e.forecast) } : {}), budget: usd(budgetUsd) },
    action: 'Open Analytics › Cost to see which Workers and products drive the spend, and look for runaway findings. Cloudflare\'s spending limit covers only requests and CPU time.',
    docsUrl: PRICES.docs,
  };
}
