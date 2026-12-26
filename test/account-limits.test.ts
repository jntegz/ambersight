// SPDX-License-Identifier: AGPL-3.0-only
// Spending limits, plan counts, queue backlogs, suggested D1 indexes and previews on custom domains.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { countFindings, mergeSpend, queueFindings, spendFindings, type QueueFacts } from '../src/worker/accountLimits';
import { CfClient, type SpendPolicy } from '../src/worker/cf';
import type { WorkerMeta } from '../src/worker/checks';
import { exposureFindings, type InventoryFacts } from '../src/worker/hygiene';
import { runScan } from '../src/worker/scan';
import type { Env } from '../src/worker/env';
import { setSettings } from '../src/worker/db';
import { defaultConfig } from '../src/shared/config';
import { checkOf, CHECK_TITLES, findingSentence } from '../src/shared/findings';
import { createD1 } from './d1';
import { fakeFetch, NOW } from './fixtures';

const HOUR = 3_600_000;
const iso = (t: number) => `${new Date(t).toISOString().slice(0, 19)}Z`;
const hoursAgo = (n: number) => iso(Math.floor(NOW.getTime() / HOUR) * HOUR - n * HOUR);
afterEach(() => vi.unstubAllGlobals());

const answer = (result: unknown, extra: object = {}) => new Response(JSON.stringify({ success: true, result, errors: [], ...extra }), { headers: { 'Content-Type': 'application/json' } });
const refuse = (status: number) => new Response(JSON.stringify({ success: false, errors: [{ message: 'no' }] }), { status });

describe('spending limits', () => {
  const policy = (over: Partial<SpendPolicy>): SpendPolicy => ({ id: 'p1', product: 'workers', blocks: true, thresholdCents: 5_000, status: 'below_limit', balanceCents: 1_000, periodEnd: '2026-12-01T00:00:00Z', ...over });
  const codes = (...p: SpendPolicy[]) => spendFindings(NOW, p).map((f) => [f.code, f.severity]);

  it('warns from 80%, and is critical while an alert can still be sent', () => {
    expect(codes(policy({ balanceCents: 3_999 }))).toEqual([]);
    expect(codes(policy({ balanceCents: 4_000 }))).toEqual([['spend-limit-workers', 'warning']]);
    expect(codes(policy({ balanceCents: 4_500 }))).toEqual([['spend-limit-workers', 'critical']]);
    const [f] = spendFindings(NOW, [policy({ status: 'limit_reached', balanceCents: 5_100 })]);
    expect(f.message).toContain('The $50.00 spending limit for Workers is reached. Cloudflare stops every Worker in the account');
    expect(f.message).toContain('until 2026-12-01');
  });

  it('claims nothing without a figure for this billing period', () => {
    expect(codes(policy({ status: 'unavailable', balanceCents: null }), policy({ status: 'no_current_period', balanceCents: 9_000 }), policy({ balanceCents: 5_000, periodEnd: '2026-11-01T00:00:00Z' }))).toEqual([]);
  });

  it('tells an e-mail alert from a limit, and shows the worst of several', () => {
    const alert = policy({ id: 'p2', blocks: false, thresholdCents: 1_000, balanceCents: 1_200, status: 'limit_reached' });
    expect(codes(policy({ blocks: false, balanceCents: 4_900 }))).toEqual([]);
    expect(codes(alert)).toEqual([['spend-limit-workers', 'warning']]);
    expect(codes(alert, policy({ balanceCents: 4_700 }), policy({ id: 'p3', product: 'durable_objects', balanceCents: 4_100 }))).toEqual([['spend-limit-workers', 'critical'], ['spend-limit-durable-objects', 'warning']]);
  });

  it('keeps the last figure of a policy Cloudflare could not evaluate, unless the policy changed', () => {
    const before = [policy({ balanceCents: 4_600 })];
    const blank = policy({ status: 'unavailable', balanceCents: null });
    expect(mergeSpend(before, [blank])).toEqual(before);
    expect(mergeSpend(before, [{ ...blank, thresholdCents: 9_000 }])[0].status).toBe('unavailable');
    expect(mergeSpend(before, [])).toEqual([]);
  });
});

describe('plan counts', () => {
  it('speaks up from 80%, warns at the limit and is silent once Cloudflare raised it', () => {
    const codes = (plan: 'free' | 'paid', workers: number, d1: number | null) => countFindings(plan, { workers, d1 }).map((f) => [f.code, f.severity]);
    expect(codes('free', 79, 7)).toEqual([]);
    expect(codes('free', 80, 8)).toEqual([['workers-count', 'info'], ['d1-count', 'info']]);
    expect(codes('free', 100, 10)).toEqual([['workers-count', 'warning'], ['d1-count', 'warning']]);
    expect(codes('free', 1, null)).toEqual([]);
    expect(codes('paid', 400, 5_000)).toEqual([['workers-count', 'info']]);
    expect(codes('paid', 620, 5_000)).toEqual([]);
  });
});

describe('queue checks', () => {
  const facts = (over: Partial<QueueFacts>): QueueFacts => ({ queues: [{ id: 'q1', name: 'jobs', deadLetter: false, consumed: true }], activity: [], waiting: new Map(), ...over });
  const grows = (...n: (number | undefined)[]) => [{ id: 'q1', lost: 0, waiting: Object.fromEntries(n.flatMap((v, i) => (v === undefined ? [] : [[hoursAgo(4 - i), v]]))) }];
  const codes = (f: QueueFacts) => queueFindings(NOW, f).map((x) => x.code);

  it('reports a backlog only when it grows hour after hour', () => {
    expect(codes(facts({ activity: grows(50, 90, 200, 400) }))).toEqual(['queue-backlog-q1']);
    expect(codes(facts({ activity: grows(50, 90, 80, 400) }))).toEqual([]);
    expect(codes(facts({ activity: grows(300, 310, 320, 330) }))).toEqual([]);
    expect(codes(facts({ activity: grows(1, 5, 20, 60) }))).toEqual([]);
    expect(codes(facts({ activity: grows(50, undefined, 200, 400) }))).toEqual([]);
  });

  it('reports messages that were lost', () => {
    const [f] = queueFindings(NOW, facts({ activity: [{ id: 'q1', waiting: {}, lost: 3 }] }));
    expect(f).toMatchObject({ code: 'queue-messages-lost-q1', severity: 'warning', evidence: { queue: 'jobs', lost: 3 } });
  });

  it('reports what waits in a dead-letter queue, and leaves one that empties itself alone', () => {
    const dlq = (consumed: boolean, messages: number, oldestHours: number | null) => codes(facts({
      queues: [{ id: 'q9', name: 'jobs-dlq', deadLetter: true, consumed }],
      waiting: new Map([['q9', { messages, oldest: oldestHours === null ? null : iso(NOW.getTime() - oldestHours * HOUR) }]]),
    }));
    expect(dlq(false, 2, null)).toEqual(['queue-dead-letter-q9']);
    expect(dlq(false, 0, null)).toEqual([]);
    expect(dlq(true, 2, 0.1)).toEqual([]);
    expect(dlq(true, 2, 30)).toEqual(['queue-dead-letter-q9']);
    const action = (retention?: number) => queueFindings(NOW, facts({
      queues: [{ id: 'q9', name: 'jobs-dlq', deadLetter: true, consumed: false, retention }], waiting: new Map([['q9', { messages: 2, oldest: null }]]),
    }))[0].action;
    expect(action(345_600)).toContain('deletes its messages after 4 days.');
    expect(action(86_400)).toContain('after 24 hours.');
    expect(action()).toContain("when the queue's retention period ends.");
  });
});

describe('names from the account', () => {
  it('read as data in the sentence, so a link in one is not a link in the mail', () => {
    const name = 'see https://bad.example';
    const said = queueFindings(NOW, {
      queues: [{ id: 'q1', name, deadLetter: false, consumed: true }, { id: 'q2', name, deadLetter: true, consumed: false }],
      activity: [{ id: 'q1', lost: 1, waiting: Object.fromEntries([50, 90, 200, 400].map((n, i) => [hoursAgo(4 - i), n])) }],
      waiting: new Map([['q2', { messages: 1, oldest: null }]]),
    }).map(findingSentence);
    expect(said).toHaveLength(3);
    for (const x of said) {
      expect(x).toContain('"see https[:]//bad.example"');
      expect(x).not.toContain('https://');
    }
  });
});

describe('previews on a custom domain', () => {
  const meta = { name: 'app', groups: [], handlers: ['fetch'], workersDev: false, previewsEnabled: false, listed: true, bindings: [], deployments: [], compatibilityFlags: [] } as unknown as WorkerMeta;
  const inv = (domain: object, access: InventoryFacts['access'] = null) => ({
    bindingsComplete: true, refreshed: true, storage: [], routes: [], domains: [{ id: 'd1', hostname: 'app.example.com', script: 'app', ...domain }],
    access, workersSubdomain: 'me', trackingDays: 1, retentionDays: 30,
  }) as InventoryFacts;
  const codes = (i: InventoryFacts, accessCheck = false) => exposureFindings([meta], i, accessCheck).map((f) => f.code);

  it('is reported unless Access covers it', () => {
    expect(codes(inv({}))).toEqual([]);
    expect(codes(inv({ previews: true }))).toEqual(['domain-previews']);
    expect(findingSentence(exposureFindings([meta], inv({ previews: true }), false)[0])).toBe('Previews of this Worker are public on "*.app.example.com".');
    expect(codes(inv({ previews: true }, [{ domains: ['*.app.example.com'] }]))).toEqual([]);
    expect(codes(inv({ previews: true }, [{ previewWorkers: ['app'] }]))).toEqual([]);
    expect(codes(inv({ previews: true }, [{ allPreviews: true }]))).toEqual([]);
    // An application for the hostname itself does not reach the names below it.
    expect(codes(inv({ previews: true }, [{ domains: ['app.example.com'] }]))).toEqual(['domain-previews']);
  });

  it('does not call a hostname public that serves previews only', () => {
    expect(codes(inv({}, []), true)).toEqual(['not-behind-access']);
    expect(codes(inv({ previews: true, off: true }, [{ allPreviews: true }]), true)).toEqual([]);
  });
});

/** A paid account with a queue, its dead-letter queue, a D1 database, spending limits and a domain with previews. */
function account() {
  const say = {
    spend: () => answer([
      { id: 'p1', product_id: 'workers', action: 'usage_block', enabled: true, threshold_cents: 5_000, notification_email: 'someone@example.com', name: 'Private name', current_state: { status: 'below_limit', balance_cents: 4_600, billing_period_end: '2026-12-01T00:00:00Z' } },
      { id: 'p2', product_id: 'durable_objects', action: 'usage_block', enabled: false, threshold_cents: 100, current_state: { status: 'disabled', balance_cents: 0, billing_period_end: null } },
    ]) as Response,
    indexes: () => answer({ recommendations: { items: [{
      database_id: 'db-1', generated_at: '2026-11-09T02:00:00Z', priority: 'high', type: 'index_suggestion', reasoning: 'x', summary: 'x',
      suggestions: [{ kind: 'index_creation', sql: 'CREATE INDEX idx_orders_user ON orders(user_id)' }],
      impacted_queries: [{ query: "SELECT * FROM orders WHERE user_id = 'private'", metrics: { execution_count: 320, total_rows_read: 1_250_000 } }],
    }] } }) as Response,
    waiting: () => answer({ backlog_count: 7, backlog_bytes: 900, oldest_message_timestamp_ms: NOW.getTime() - 50 * HOUR }) as Response,
    queues: () => ({ backlog: [40, 90, 200, 500].map((n, i) => ({ avg: { messages: n }, dimensions: { queueId: 'q-jobs', datetimeHour: hoursAgo(4 - i) } })), ended: [
      { count: 900, dimensions: { queueId: 'q-jobs', actionType: 'DeleteMessage', outcome: 'success' } },
      { count: 4, dimensions: { queueId: 'q-jobs', actionType: 'DeleteMessage', outcome: 'fail' } },
    ] }) as object | string | number,
  };
  const calls: string[] = [];
  const f = fakeFetch({
    queues: [
      { queue_id: 'q-jobs', queue_name: 'jobs', producers_total_count: 1, consumers: [{ type: 'worker', script: 'api', dead_letter_queue: 'jobs-dlq' }], consumers_total_count: 1 },
      { queue_id: 'q-dlq', queue_name: 'jobs-dlq', producers: [], consumers: [] },
    ],
    respond: (path, body) => {
      if (/spend-policies|insights|\/metrics$/.test(path)) calls.push(path);
      if (path.endsWith('/billing/spend-policies')) return say.spend();
      if (path.endsWith('/d1/insights/recommendations')) return say.indexes();
      if (path.endsWith('/d1/database')) return answer([{ uuid: 'db-1', name: 'shop' }]);
      if (path.endsWith('/queues/q-dlq/metrics')) return say.waiting();
      if (path.endsWith('/workers/domains')) return answer([{ id: 'd1', hostname: 'app.example.com', service: 'api', enabled: true, previews_enabled: true }]);
      if (body?.includes('queueBacklogAdaptiveGroups')) {
        calls.push('queueActivity');
        const r = say.queues();
        if (typeof r === 'number') return new Response('<html>', { status: r });
        return new Response(JSON.stringify(typeof r === 'string' ? { data: null, errors: [{ message: r }] } : { data: { viewer: { accounts: [r] } }, errors: null }));
      }
      return undefined;
    },
  });
  return { say, calls, fetch: f.fn };
}

describe('in a scan', () => {
  const start = async () => {
    const DB = await createD1();
    const env = { DB, CF_API_TOKEN: 't', CF_ACCOUNT_ID: 'acc1', PLAN: 'paid' } as unknown as Env;
    const config = defaultConfig();
    config.plan = 'paid';
    await setSettings(DB, { config: JSON.stringify(config) }).run();
    const a = account();
    vi.stubGlobal('fetch', a.fetch);
    const scan = (hours: number) => runScan(env, new Date(NOW.getTime() + hours * HOUR), { account: 'acc1', force: true });
    const open = async () => (await DB.prepare(`SELECT id FROM findings WHERE status = 'open'`).all<{ id: string }>()).results.map((r) => r.id);
    return { ...a, DB, scan, open };
  };
  const NEW = ['budget:*:spend-limit-workers', 'usage:*:d1-missing-index-', 'usage:*:queue-dead-letter-q-dlq', 'usage:*:queue-messages-lost-q-jobs', 'usage:*:queue-backlog-q-jobs', 'exposure:api:domain-previews'];

  it('raises each of them, stores nothing private, and names them all', async () => {
    const { scan, open, DB } = await start();
    await scan(-1);
    await scan(0);
    const ids = await open();
    for (const want of NEW) expect(ids.some((id) => id.includes(want)), want).toBe(true);
    const state = JSON.stringify((await DB.prepare('SELECT key, value FROM account_state').all()).results) + JSON.stringify((await DB.prepare('SELECT * FROM findings').all()).results);
    expect(state).toContain('CREATE INDEX idx_orders_user ON orders(user_id)');
    for (const secret of ['someone@example.com', 'Private name', 'private']) expect(state).not.toContain(secret);
    for (const f of (await DB.prepare('SELECT module, code FROM findings').all<{ module: 'usage'; code: string }>()).results) expect(CHECK_TITLES[checkOf(f)], f.code).toBeTruthy();
  });

  it('keeps them open through an outage, and closes them when they are over', async () => {
    const { scan, open, say } = await start();
    await scan(-1);
    await scan(0);
    const before = (await open()).filter((id) => NEW.some((n) => id.includes(n))).sort();
    expect(before).toHaveLength(NEW.length);
    say.spend = say.waiting = say.indexes = () => new Response('<html>', { status: 502 });
    say.queues = () => 502;
    // Long enough for the daily inventory as well.
    for (const h of [1, 8, 25]) await scan(h);
    expect((await open()).filter((id) => NEW.some((n) => id.includes(n))).sort()).toEqual(before);
    say.spend = () => answer([]);
    say.waiting = () => answer({ backlog_count: 0, backlog_bytes: 0, oldest_message_timestamp_ms: 0 });
    say.indexes = () => answer({ recommendations: { items: [] } });
    say.queues = () => ({ backlog: [], ended: [] });
    await scan(52);
    expect((await open()).filter((id) => NEW.some((n) => id.includes(n)))).toEqual(before.filter((id) => id.includes('domain-previews')));
  });

  it('keeps a dead-letter finding through a failed read on an account that refuses the other queue data', async () => {
    const { scan, open, say } = await start();
    say.queues = () => 'unknown field';
    await scan(-1);
    await scan(0);
    const dead = 'acc1/usage:*:queue-dead-letter-q-dlq';
    expect(await open()).toContain(dead);
    say.waiting = () => new Response('<html>', { status: 502 });
    await scan(1);
    expect(await open()).toContain(dead);
    // Not for good.
    for (const h of [24, 48, 75]) await scan(h);
    expect(await open()).not.toContain(dead);
  });

  it('asks an account that refuses again only a day later', async () => {
    const { scan, say, calls } = await start();
    await scan(-1);
    say.spend = () => refuse(403);
    say.queues = () => 'unknown field';
    const seen = async (h: number) => { calls.length = 0; await scan(h); return [calls.includes('queueActivity'), calls.some((c) => c.endsWith('spend-policies'))]; };
    // Close to the limit, so it is read with every scan.
    expect(await seen(0)).toEqual([true, true]);
    expect((await seen(1))[0]).toBe(false);
    expect((await seen(26))).toEqual([true, true]);
  });
});

describe('more dead-letter queues than one scan asks about', () => {
  const N = 12;
  const id = (i: number) => `dlq-${String(i).padStart(2, '0')}`;
  async function start(failing: (i: number) => boolean = () => false) {
    const DB = createD1();
    const env = { DB, CF_API_TOKEN: 't', CF_ACCOUNT_ID: 'acc1', PLAN: 'paid' } as unknown as Env;
    const asked: string[] = [];
    const f = fakeFetch({
      queues: Array.from({ length: N }, (_, i) => [
        { queue_id: `q-${i}`, queue_name: `jobs-${i}`, producers_total_count: 1, consumers: [{ type: 'worker', dead_letter_queue: id(i) }], consumers_total_count: 1 },
        { queue_id: id(i), queue_name: id(i), producers: [], consumers: [] },
      ]).flat(),
      respond: (path) => {
        const m = /\/queues\/(dlq-(\d+))\/metrics$/.exec(path);
        if (!m) return undefined;
        asked.push(m[1]);
        return failing(Number(m[2])) ? refuse(500) : answer({ backlog_count: 3, backlog_bytes: 9, oldest_message_timestamp_ms: 0 });
      },
    });
    vi.stubGlobal('fetch', f.fn);
    const scan = async (hours: number, continuation = false) => {
      asked.length = 0;
      await runScan(env, new Date(NOW.getTime() + hours * HOUR), { account: 'acc1', force: true, continuation });
      return [...asked].sort();
    };
    const open = async () => (await DB.prepare(`SELECT code FROM findings WHERE status = 'open' AND code LIKE 'queue-dead-letter-%' ORDER BY code`).all<{ code: string }>()).results.map((r) => r.code);
    const events = async () => (await DB.prepare(`SELECT kind FROM finding_events WHERE check_id LIKE 'usage:queue-dead-letter-%'`).all<{ kind: string }>()).results.map((r) => r.kind);
    await scan(-1); // the inventory
    return { scan, open, events };
  }

  it('gives each its turn, and leaves the findings of the others open', async () => {
    const { scan, open, events } = await start();
    expect(await scan(0)).toHaveLength(10);
    expect(await open()).toHaveLength(10);
    // The two that are left go first.
    expect(await scan(1)).toEqual(expect.arrayContaining([id(10), id(11)]));
    expect(await open()).toHaveLength(N);
    await scan(1.1, true);
    for (const h of [2, 3, 4, 5]) await scan(h);
    expect(await open()).toHaveLength(N);
    expect(new Set(await events())).toEqual(new Set(['opened']));
  });

  it('does not wait for some that cannot be read', async () => {
    const { scan, open } = await start((i) => i < 10);
    await scan(0);
    await scan(1);
    expect(await open()).toEqual([`queue-dead-letter-${id(10)}`, `queue-dead-letter-${id(11)}`]);
  });
});

describe('queue operations', () => {
  it('asks by the name the API knows, so billed operations are counted and not rows', async () => {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', async (_u: string, init: RequestInit) => {
      const q = JSON.parse(String(init.body)).query as string;
      bodies.push(q);
      if (q.includes('queueID')) return new Response(JSON.stringify({ data: null, errors: [{ message: 'unknown field "queueID"' }] }));
      return new Response(JSON.stringify({ data: { viewer: { accounts: [{ queueMessageOperationsAdaptiveGroups: [{ count: 10, sum: { billableOperations: 30 }, dimensions: { queueId: 'q1', datetimeHour: hoursAgo(1) } }] }] } }, errors: null }));
    });
    const r = await new CfClient('t', 'acc1').resourceOps(new Date(NOW.getTime() - HOUR), NOW, ['queues']);
    expect(r).toMatchObject({ rows: [{ kind: 'queues', resource: 'q1', ops: 30, metrics: { 'queues.ops': 30 } }], downgraded: [], failed: [] });
    expect(bodies).toHaveLength(1);
  });
});
