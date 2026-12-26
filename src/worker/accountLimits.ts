// Checks on the account as a whole: Cloudflare's own spending limits, how many Workers and databases
// the plan allows, and messages that queues are holding or have lost.
// Pure functions over facts loaded by scan.ts.
// SPDX-License-Identifier: AGPL-3.0-only

import { ACCOUNT_LIMITS } from '../shared/limits';
import type { Finding, Severity } from '../shared/types';
import type { QueueActivity, SpendPolicy } from './cf';
import { finding, fmt, pct } from './checks';

const DOCS = {
  workersSpend: 'https://developers.cloudflare.com/workers/platform/spend-management/',
  doSpend: 'https://developers.cloudflare.com/durable-objects/platform/spend-management/',
  workers: 'https://developers.cloudflare.com/workers/platform/limits/#number-of-workers',
  d1: 'https://developers.cloudflare.com/d1/platform/limits/',
  deadLetter: 'https://developers.cloudflare.com/queues/configuration/dead-letter-queues/',
  queueMetrics: 'https://developers.cloudflare.com/queues/observability/metrics/',
};

const HOUR = 3_600_000;
const RANK: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };
const usd = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// ---- Spending limits (Workers Paid) --------------------------------------------------------

const PRODUCTS: Record<string, { code: string; name: string; stops: string; docs: string }> = {
  workers: { code: 'spend-limit-workers', name: 'Workers', stops: 'every Worker in the account: requests, Cron Triggers and queue consumers', docs: DOCS.workersSpend },
  durable_objects: { code: 'spend-limit-durable-objects', name: 'Durable Objects', stops: 'every Durable Object in the account', docs: DOCS.doSpend },
};
/** Near a limit that blocks, warn from here; the same share at which Cloudflare's dashboard says "Near limit". */
const SPEND_WARN = 0.8;
/** From here it is critical, while there is still time: once Workers are stopped, no alert goes out. */
const SPEND_CRITICAL = 0.9;

/** Spending limits that are close or reached. One finding per product, for the worst of its policies. */
export function spendFindings(now: Date, policies: SpendPolicy[]): Finding[] {
  const worst = new Map<string, Finding>();
  for (const p of policies) {
    const product = PRODUCTS[p.product];
    // "No figure" is not "nothing spent", and a figure of the last billing period says nothing about this one.
    if (!product || p.balanceCents === null || (p.status !== 'below_limit' && p.status !== 'limit_reached')) continue;
    if (p.periodEnd && Date.parse(p.periodEnd) <= now.getTime()) continue;
    const reached = p.status === 'limit_reached' || p.balanceCents >= p.thresholdCents;
    const share = p.balanceCents / p.thresholdCents;
    // An e-mail alert stops nothing, and Cloudflare writes when it is reached.
    if (!reached && (!p.blocks || share < SPEND_WARN)) continue;
    const until = p.periodEnd ? ` until ${p.periodEnd.slice(0, 10)}` : ' until the next billing period';
    const f = finding(
      'budget', '*', product.code, p.blocks && (reached || share >= SPEND_CRITICAL) ? 'critical' : 'warning',
      !p.blocks ? `${product.name} spending passed the ${usd(p.thresholdCents)} you set an e-mail alert for.`
        : reached ? `The ${usd(p.thresholdCents)} spending limit for ${product.name} is reached. Cloudflare stops ${product.stops}${until}.`
        : `${product.name} spending is at ${pct(share)} of the ${usd(p.thresholdCents)} limit. At the limit, Cloudflare stops ${product.stops}${until}.`,
      { spent: usd(p.balanceCents), limit: usd(p.thresholdCents), ...(p.periodEnd ? { periodEnds: p.periodEnd.slice(0, 10) } : {}) },
      p.blocks
        ? 'Find what drives the spend under Analytics › Cost. If it is expected, raise the limit in the Cloudflare dashboard under Billing › Spend Management before it is reached. Ambersight stops too if it runs in this account.'
        : 'Nothing is blocked. Find what drives the spend under Analytics › Cost, and raise the alert in the Cloudflare dashboard under Billing › Spend Management if it is expected.',
      product.docs,
    );
    const seen = worst.get(product.code);
    if (!seen || RANK[f.severity] < RANK[seen.severity]) worst.set(product.code, f);
  }
  return [...worst.values()];
}

/** The policies to keep: a new read, with the earlier figure for a policy Cloudflare could not evaluate this time. */
export function mergeSpend(before: SpendPolicy[], read: SpendPolicy[]): SpendPolicy[] {
  return read.map((p) => (p.status !== 'unavailable' ? p : (before.find((b) => b.id === p.id && b.thresholdCents === p.thresholdCents && b.blocks === p.blocks) ?? p)));
}

// ---- How many the plan allows --------------------------------------------------------------

export function countFindings(plan: 'free' | 'paid', counts: { workers: number; d1: number | null }): Finding[] {
  const out: Finding[] = [];
  const check = (code: string, used: number, limit: number | null, what: string, action: string, docs: string) => {
    // More than the plan allows means Cloudflare raised the limit for this account: its number is not known here.
    if (!limit || used < limit * 0.8 || used > limit) return;
    out.push(finding('budget', '*', code, used >= limit ? 'warning' : 'info', `The account has ${fmt(used)} of the ${fmt(limit)} ${what} its plan allows.`, { used, limit }, action, docs));
  };
  check('workers-count', counts.workers, ACCOUNT_LIMITS[plan].workers, 'Workers',
    `At the limit, a deploy that creates a Worker fails. Delete the ones nobody uses (see Zombies), or ${plan === 'free' ? 'move to Workers Paid, which allows 500' : 'ask Cloudflare for a higher limit'}.`, DOCS.workers);
  if (counts.d1 !== null) {
    check('d1-count', counts.d1, ACCOUNT_LIMITS[plan].d1, 'D1 databases',
      'At the limit, no new database can be created. Delete unused databases (see Zombies), or move to Workers Paid.', DOCS.d1);
  }
  return out;
}

// ---- Queues ---------------------------------------------------------------------------------

export interface QueueFacts {
  /** `retention`: seconds a message is kept, when Cloudflare reports it. */
  queues: { id: string; name: string; deadLetter: boolean; consumed: boolean; retention?: number }[];
  /** Null when this scan did not read it. */
  activity: QueueActivity[] | null;
  /** Dead-letter queues whose backlog this scan read. */
  waiting: Map<string, { messages: number; oldest: string | null }>;
}

/** Below this, a backlog that grows is ordinary batching. */
const MIN_BACKLOG = 100;

export function queueFindings(now: Date, q: QueueFacts): Finding[] {
  const out: Finding[] = [];
  const activity = new Map((q.activity ?? []).map((a) => [a.id, a]));
  // The last four full hours, oldest first.
  const thisHour = Math.floor(now.getTime() / HOUR) * HOUR;
  const hours = [4, 3, 2, 1].map((n) => `${new Date(thisHour - n * HOUR).toISOString().slice(0, 19)}Z`);
  const many = (n: number) => `${fmt(n)} ${n === 1 ? 'message' : 'messages'}`;
  for (const { id, name, deadLetter, consumed, retention } of q.queues) {
    // "after 4 days", or what holds for every queue when its own setting is not known.
    const deleted = !retention ? 'when the queue\'s retention period ends'
      : retention >= 48 * 3_600 ? `after ${Math.round(retention / 86_400)} days` : `after ${Math.max(1, Math.round(retention / 3_600))} hours`;
    const w = q.waiting.get(id);
    const age = w?.oldest ? now.getTime() - Date.parse(w.oldest) : null;
    // A dead-letter queue with a consumer empties itself: only what it leaves behind counts.
    if (deadLetter && w && w.messages > 0 && (!consumed || (age !== null && age > HOUR))) {
      const since = age === null ? '' : `, the oldest for ${age >= 48 * HOUR ? `${Math.floor(age / (24 * HOUR))} days` : `${Math.max(1, Math.round(age / HOUR))} h`}`;
      out.push(finding(
        'usage', '*', `queue-dead-letter-${id}`, 'warning',
        `${many(w.messages)} ${w.messages === 1 ? 'waits' : 'wait'} in the dead-letter queue ${name}${since}.`,
        { queue: name, waiting: w.messages, ...(w.oldest ? { oldest: w.oldest.slice(0, 16).replace('T', ' ') } : {}) },
        `They failed every retry in the queue they came from. Find the error in the consumer's logs, fix it, then send them again.${consumed ? '' : ' No Worker reads this queue, and Cloudflare deletes its messages ' + deleted + '.'}`,
        DOCS.deadLetter,
      ));
    }
    const a = activity.get(id);
    if (a && a.lost > 0) {
      out.push(finding(
        'usage', '*', `queue-messages-lost-${id}`, 'warning',
        `${many(a.lost)} in queue ${name} failed every retry in the last 24 hours and ${a.lost === 1 ? 'was' : 'were'} deleted.`,
        { queue: name, lost: a.lost },
        'Find the error in the consumer\'s logs. Set dead_letter_queue in its Wrangler config, so that failed messages are kept and can be sent again.',
        DOCS.deadLetter,
      ));
    }
    const line = hours.map((h) => a?.waiting[h]);
    if (!deadLetter && line.every((n): n is number => n !== undefined) && line[3] >= MIN_BACKLOG && line[3] >= 2 * line[0] && line.every((n, i) => i === 0 || n > line[i - 1])) {
      out.push(finding(
        'usage', '*', `queue-backlog-${id}`, 'warning',
        `The backlog of queue ${name} has grown for 3 hours, from ${fmt(line[0])} to ${many(line[3])}.`,
        { queue: name, waiting: line[3], threeHoursEarlier: line[0] },
        consumed
          ? 'Messages arrive faster than they are handled. Look for errors and retries in the consumer\'s logs, then raise max_batch_size or max_concurrency. '
            + `Cloudflare deletes messages ${deleted}.`
          : `Nothing reads this queue. Attach a consumer, or stop sending to it: Cloudflare deletes messages ${deleted}.`,
        DOCS.queueMetrics,
      ));
    }
  }
  return out;
}
