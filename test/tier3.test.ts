// Tier 3: the scan queue, the richer digest (monthly, client digests, AI summary), the client
// report (HTML), Turnstile on sign-in, and nodejs_compat as a redundant flag.
// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig, parseConfig } from '../src/shared/config';
import { verifyTurnstile } from '../src/worker/auth';
import { getSettings, setAccountState, setSettings, upsertAccount } from '../src/worker/db';
import { aiSummary, aiSummaryProblem, digestData, renderDigest } from '../src/worker/digest';
import type { Env, ScanMessage } from '../src/worker/env';
import { deprecationFindings } from '../src/worker/hygiene';
import { reportHtml } from '../src/worker/report';
import { handleQueueMessage, MAX_CONTINUATIONS, scheduledRun } from '../src/worker/scheduler';
import { runScan } from '../src/worker/scan';
import { digestDue } from '../src/worker/time';
import { createD1 } from './d1';
import { fakeFetch, NOW } from './fixtures';

afterEach(() => vi.unstubAllGlobals());

const fakeQueue = () => {
  const sent: ScanMessage[] = [];
  const q = {
    send: async (m: ScanMessage) => void sent.push(m),
    sendBatch: async (ms: { body: ScanMessage }[]) => void sent.push(...ms.map((m) => m.body)),
  } as unknown as Queue<ScanMessage>;
  return { q, sent };
};
const newEnv = (over: Partial<Env> = {}): Env => ({ DB: createD1(), ASSETS: {} as Fetcher, CF_API_TOKEN: 't', ADMIN_PASSPHRASE: 'correct horse battery', ...over });
const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result, errors: [] }));

describe('scan queue', () => {
  it('queues every due account at once instead of one per cron tick', async () => {
    vi.stubGlobal('fetch', fakeFetch().fn);
    const { q, sent } = fakeQueue();
    const e = newEnv({ SCAN_QUEUE: q });
    await e.DB.batch([setSettings(e.DB, { setup_done: '1' }), upsertAccount(e.DB, { id: 'acc1' }, NOW), upsertAccount(e.DB, { id: 'acc2' }, NOW)]);
    expect(await scheduledRun(e, NOW)).toEqual({ queued: ['acc1', 'acc2'] });
    expect(sent.map((m) => m.account)).toEqual(['acc1', 'acc2']);
    // Marked as attempted: the next tick does not queue them again while they wait.
    expect(await scheduledRun(e, new Date(NOW.getTime() + 15 * 60_000))).toBeNull();
  });

  it('continues a scan that ran out of budget in a new message, up to a limit', async () => {
    const zones = Array.from({ length: 30 }, (_, i) => ({ id: `z${i}`, name: `s${i}.com` }));
    const base = fakeFetch();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const p = new URL(String(input instanceof Request ? input.url : input)).pathname.replace('/client/v4', '');
      if (p === '/zones') return ok(zones);
      if (/^\/zones\/z\d+\//.test(p)) return ok([]);
      return base.fn(input, init);
    });
    const { q, sent } = fakeQueue();
    const e = newEnv({ SCAN_QUEUE: q });
    await upsertAccount(e.DB, { id: 'acc1' }, NOW).run();
    const r = await handleQueueMessage(e, { kind: 'scan', account: 'acc1' }, NOW);
    expect('error' in r).toBe(false);
    expect(sent).toEqual([{ kind: 'continue', account: 'acc1', step: 1 }]);
    sent.length = 0;
    await handleQueueMessage(e, { kind: 'continue', account: 'acc1', step: MAX_CONTINUATIONS }, new Date(NOW.getTime() + 60_000));
    expect(sent).toEqual([]);
  });

  it('queues the accounts again on the next tick when the queue refused them', async () => {
    vi.stubGlobal('fetch', fakeFetch().fn);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { q, sent } = fakeQueue();
    let down = true;
    const flaky = {
      send: q.send.bind(q),
      sendBatch: async (ms: { body: ScanMessage }[]) => {
        if (down) throw new Error('Queue unavailable');
        await q.sendBatch(ms);
      },
    } as unknown as Queue<ScanMessage>;
    const e = newEnv({ SCAN_QUEUE: flaky });
    await e.DB.batch([setSettings(e.DB, { setup_done: '1' }), upsertAccount(e.DB, { id: 'acc1' }, NOW), upsertAccount(e.DB, { id: 'acc2' }, NOW)]);
    // The failed send does not fail the tick, and does not count as an attempt.
    expect(await scheduledRun(e, NOW)).toBeNull();
    expect(sent).toEqual([]);
    down = false;
    expect(await scheduledRun(e, new Date(NOW.getTime() + 15 * 60_000))).toEqual({ queued: ['acc1', 'acc2'] });
    expect(sent.map((m) => m.account)).toEqual(['acc1', 'acc2']);
    logged.mockRestore();
  });

  it('drops messages for accounts that are no longer watched', async () => {
    const { q, sent } = fakeQueue();
    const e = newEnv({ SCAN_QUEUE: q });
    await upsertAccount(e.DB, { id: 'acc1', enabled: false }, NOW).run();
    expect(await handleQueueMessage(e, { kind: 'scan', account: 'acc1' }, NOW)).toEqual({ error: 'Account is no longer watched.' });
    expect(sent).toEqual([]);
  });
});

describe('digest', () => {
  it('sends the monthly digest on the 1st only', () => {
    expect(digestDue(new Date('2026-12-01T09:00:00Z'), 'UTC', 'monthly', 1, 8, null)).toBe(true);
    expect(digestDue(new Date('2026-12-02T09:00:00Z'), 'UTC', 'monthly', 1, 8, null)).toBe(false);
    expect(digestDue(new Date('2026-12-01T09:00:00Z'), 'UTC', 'monthly', 1, 8, '2026-12-01T08:30:00Z')).toBe(false);
    expect(parseConfig({ version: 1, digest: { frequency: 'monthly' } }).digest.frequency).toBe('monthly');
  });

  it('includes free limit headroom and the biggest traffic changes', async () => {
    const e = newEnv();
    await upsertAccount(e.DB, { id: 'acc1', name: 'Main' }, NOW).run();
    await e.DB.batch([
      e.DB.prepare(`INSERT INTO quota_hourly (account, metric, hour, value) VALUES ('acc1', 'kv.write', '2026-11-08T10:00:00Z', 900)`),
      e.DB.prepare(`INSERT INTO metrics_hourly (account, script, hour, requests) VALUES ('acc1', 'api', '2026-11-08T10:00:00Z', 9000), ('acc1', 'api', '2026-10-30T10:00:00Z', 1000)`),
    ]);
    const [d] = await digestData(e, NOW, defaultConfig(), 7);
    expect(d.headroom).toEqual([{ label: 'KV writes', peak: 0.9 }]);
    expect(d.movers).toEqual([{ name: 'api', now: 9000, before: 1000 }]);
    const { text, html } = renderDigest('t', 'i', [d], { periodLabel: 'This week' });
    expect(text).toContain('KV writes: 90%');
    expect(text).toContain('"api": 9,000 requests, 9.0x up');
    expect(html).toContain('Biggest changes in traffic');
  });

  it('compares 30 days with the 30 before although their hourly rows are pruned', async () => {
    const e = newEnv();
    await e.DB.batch([upsertAccount(e.DB, { id: 'acc1' }, NOW), upsertAccount(e.DB, { id: 'acc2' }, NOW)]);
    const DAY = 86_400_000;
    const daysFrom = (first: string) => {
      const out: string[] = [];
      for (let t = Date.parse(`${first}T00:00:00Z`); t <= Date.parse('2026-11-08T00:00:00Z'); t += DAY) out.push(new Date(t).toISOString().slice(0, 10));
      return out;
    };
    const add = async (account: string, script: string, first: string, requests: (day: string) => number) => {
      const days = daysFrom(first).map((day) => ({ day, requests: requests(day) }));
      await e.DB.batch([
        e.DB.prepare(
          `INSERT INTO metrics_daily (account, script, day, requests)
           SELECT ?1, ?2, json_extract(value, '$.day'), json_extract(value, '$.requests') FROM json_each(?3)`,
        ).bind(account, script, JSON.stringify(days)),
        // What the daily clean-up leaves with the default 30 days: a few hours of the earlier period.
        e.DB.prepare(
          `INSERT INTO metrics_hourly (account, script, hour, requests)
           SELECT ?1, ?2, json_extract(value, '$.day') || 'T15:00:00Z', json_extract(value, '$.requests') FROM json_each(?3)`,
        ).bind(account, script, JSON.stringify(days.filter((d) => d.day >= '2026-10-09'))),
      ]);
    };
    await add('acc1', 'steady', '2026-09-01', () => 100);
    await add('acc1', 'grew', '2026-09-01', (day) => (day >= '2026-10-10' ? 300 : 100));
    // Watched only since the end of the earlier period: there is nothing to compare with.
    await add('acc2', 'new', '2026-10-05', () => 100);
    const digests = await digestData(e, NOW, defaultConfig(), 30);
    const movers = (id: string) => digests.find((d) => d.id === id)!.movers;
    expect(movers('acc1')).toEqual([{ name: 'grew', now: 9000, before: 3000 }]);
    expect(movers('acc2')).toEqual([]);
  });

  describe('requests and errors over 30 days', () => {
    const DAY = 86_400_000;
    /** 1,000 requests and 1 error an hour since 1 August, by hour from `hourlyFrom` on and by day up to yesterday. */
    const steady = async (hourlyFrom: string) => {
      const e = newEnv();
      const days: string[] = [];
      for (let t = Date.parse('2026-08-01T00:00:00Z'); t < NOW.getTime(); t += DAY) days.push(new Date(t).toISOString().slice(0, 10));
      const hours = days.flatMap((d) => Array.from({ length: 24 }, (_, h) => `${d}T${String(h).padStart(2, '0')}:00:00Z`))
        .filter((h) => h >= hourlyFrom && Date.parse(h) < NOW.getTime());
      await e.DB.batch([
        upsertAccount(e.DB, { id: 'acc1' }, NOW),
        e.DB.prepare(`INSERT INTO metrics_daily (account, script, day, requests, errors) SELECT 'acc1', 'api', value, 24000, 24 FROM json_each(?1)`).bind(JSON.stringify(days.slice(0, -1))),
        e.DB.prepare(`INSERT INTO metrics_hourly (account, script, hour, requests, errors) SELECT 'acc1', 'api', value, 1000, 1 FROM json_each(?1)`).bind(JSON.stringify(hours)),
      ]);
      return e;
    };
    const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString().slice(0, 13) + ':00:00Z';
    const read = async (e: Env, retentionDays: number, days = 30) => (await digestData(e, NOW, { ...defaultConfig(), retentionDays }, days))[0];
    /** Within the one day at the start of the period that the daily totals cannot split. */
    const expectWhole = (d: { requests: number; errors: number; movers: unknown[] }) => {
      expect(d.requests).toBeGreaterThanOrEqual(30 * 24_000);
      expect(d.requests).toBeLessThanOrEqual(31 * 24_000);
      expect(d.errors).toBe(d.requests / 1_000);
      expect(d.movers).toEqual([]);
    };

    it.each([7, 14, 29])('are complete when hourly history is kept for %i days', async (kept) => {
      expectWhole(await read(await steady(ago(kept)), kept));
    });

    it('are complete while hourly history fills up after it was set to a longer time', async () => {
      expectWhole(await read(await steady(ago(10)), 90));
    });

    it('are exact, to the hour, when the hourly history covers the period', async () => {
      const hoursIn = (days: number) => (NOW.getTime() - Date.parse(ago(days))) / 3_600_000;
      const whole = await steady(ago(30));
      for (const days of [1, 7, 30]) expect((await read(whole, 30, days)).requests).toBe(Math.ceil(hoursIn(days)) * 1_000);
      expect((await read(await steady(ago(90)), 90)).requests).toBe(Math.ceil(hoursIn(30)) * 1_000);
    });
  });

  it('sends a client its own account\'s digest, only to addresses in DIGEST_TO', async () => {
    vi.stubGlobal('fetch', fakeFetch({ fleets: { acc2: { workers: [], scripts: [] } } }).fn);
    const sent: { to: string | string[]; subject: string }[] = [];
    const e = newEnv({ EMAIL_FROM: 'a@example.com', DIGEST_TO: 'me@example.com, client@example.com', EMAIL: { send: async (m) => void sent.push(m) } });
    const config = defaultConfig();
    config.digest = { ...config.digest, frequency: 'daily', hour: 0 };
    config.alerts.critical.instant = 'off';
    config.accounts = { acc1: { label: 'Client A', digestTo: ['client@example.com', 'stranger@example.com'] } };
    await e.DB.batch([upsertAccount(e.DB, { id: 'acc1' }, NOW), upsertAccount(e.DB, { id: 'acc2', name: 'Other' }, NOW), setSettings(e.DB, { config: JSON.stringify(config) })]);
    // The scan sends the digest that is due, with the saved config.
    await runScan(e, NOW, { account: 'acc1' });
    const client = sent.find((m) => m.subject.startsWith('Ambersight · "Client A"'));
    expect(client?.to).toEqual(['client@example.com']);
    expect(sent.some((m) => m.subject.startsWith('Ambersight: '))).toBe(true);
  });

  it('adds a plain-language summary from Workers AI when switched on, and skips it on failure', async () => {
    const e = newEnv({ AI: { run: async () => ({ response: 'Fix the public preview URLs on api first — then the cron.' }) } });
    const config = defaultConfig();
    const d = [{ id: 'a', label: 'A', plan: 'free' as const, rows: [{ id: '1', script: 'api', severity: 'critical' as const, message: 'Preview URLs are public', action: 'x' }], requests: 0, errors: 0, added: [], removed: [], deploys: [], headroom: [], movers: [], cost: null, cfAlerts: 0, housekeeping: { open: 0, resolved: 0 }, tags: new Map() }];
    expect(await aiSummary(e, config, d)).toBeNull(); // off by default
    config.digest.aiSummary = true;
    expect(await aiSummary(e, config, d)).toBe('Fix the public preview URLs on api first , then the cron.');
    expect(await aiSummary(newEnv({ AI: { run: async () => { throw new Error('quota'); } } }), config, d)).toBeNull();
    expect(await aiSummary(newEnv(), config, d)).toBeNull(); // no binding
    // Newer models answer in the chat completions form.
    expect(await aiSummary(newEnv({ AI: { run: async () => ({ choices: [{ message: { content: 'Start with api.' } }] }) } }), config, d)).toBe('Start with api.');
  });

  it('says in Settings why the summary is missing, until it works or the model changes', async () => {
    const state: { answer: () => unknown } = { answer: () => { throw new Error('5028: This model was deprecated on 2026-11-20 https://api.example/secret'); } };
    const e = newEnv({ AI: { run: async () => state.answer() } });
    const config = defaultConfig();
    config.digest.aiSummary = true;
    const d = [{ id: 'a', label: 'A', plan: 'free' as const, rows: [{ id: '1', script: 'api', severity: 'critical' as const, message: 'x', action: 'x' }], requests: 0, errors: 0, added: [], removed: [], deploys: [], headroom: [], movers: [], cost: null, cfAlerts: 0, housekeeping: { open: 0, resolved: 0 }, tags: new Map() }];
    const problem = async (c = config) => aiSummaryProblem(await getSettings(e.DB), c);
    expect(await problem()).toBeNull();
    expect(await aiSummary(e, config, d)).toBeNull();
    expect(await problem()).toBe('Cloudflare has retired this model. Choose another one.');
    // Cloudflare's own text is not kept.
    expect(JSON.stringify(await getSettings(e.DB))).not.toContain('api.example');
    expect(await problem({ ...config, digest: { ...config.digest, aiModel: '@cf/other/model' } })).toBeNull();
    expect(await problem({ ...config, digest: { ...config.digest, aiSummary: false } })).toBeNull();
    for (const [thrown, says] of [
      ["4006: you have used up your daily free allocation of 10,000 neurons, please upgrade to Cloudflare's Workers Paid plan if you would like to continue usage.", 'free daily allocation'],
      ['3036: Account limited', 'free daily allocation'],
      ['5035: not on this plan', 'needs Workers Paid'],
      ['5028: gone', 'retired'],
      ['5007: No such model @cf/x/y or task', 'does not know'],
      ['3040: Capacity temporarily exceeded, please try again. (request 1410350281)', 'did not answer'],
    ]) {
      state.answer = () => { throw new Error(thrown); };
      await aiSummary(e, config, d);
      expect(await problem(), thrown).toContain(says);
    }
    // A digest with nothing to summarise did not fail.
    expect(await aiSummary(e, config, [{ ...d[0], rows: [] }])).toBeNull();
    expect(await problem()).toBeNull();
    state.answer = () => ({ response: '' });
    await aiSummary(e, config, d);
    expect(await problem()).toContain('no text');
    state.answer = () => ({ response: 'Fix api.' });
    expect(await aiSummary(e, config, d)).toBe('Fix api.');
    expect(await problem()).toBeNull();
  });
});

describe('client report', () => {
  it('renders one account as self-contained HTML', async () => {
    vi.stubGlobal('fetch', fakeFetch().fn);
    const e = newEnv();
    await upsertAccount(e.DB, { id: 'acc1', name: 'Test account' }, NOW).run();
    await runScan(e, NOW, { account: 'acc1' });
    const { html, title } = await reportHtml(e, 'acc1', 30, NOW);
    // Handed to the client: the label from Settings, or a neutral one, never Cloudflare's account name.
    expect(title).toBe('Account acc1 2026-11-09');
    expect(html).not.toContain('Test account');
    expect(html).toContain('Report for 2026-10-10 to 2026-11-09.');
    expect(html).toContain('Last 30 days');
    expect(html).not.toContain('<script');
  });
});

describe('Turnstile on sign-in', () => {
  it('is skipped when not configured, and checks the token with siteverify when it is', async () => {
    expect(await verifyTurnstile(newEnv(), undefined, '1.2.3.4')).toBe(true);
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(input));
      const token = (init?.body as FormData).get('response');
      return new Response(JSON.stringify({ success: token === 'good' }));
    });
    const e = newEnv({ TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET: 'secret' });
    expect(await verifyTurnstile(e, 'good', '1.2.3.4')).toBe(true);
    expect(await verifyTurnstile(e, 'bad', '1.2.3.4')).toBe(false);
    expect(await verifyTurnstile(e, undefined, '1.2.3.4')).toBe(false);
    expect(calls).toEqual(['https://challenges.cloudflare.com/turnstile/v0/siteverify', 'https://challenges.cloudflare.com/turnstile/v0/siteverify']);
  });
});

describe('redundant compatibility flags', () => {
  it('flags nodejs_compat from the 2026-08-04 compatibility date, when it became the default', () => {
    const meta = (date: string) => ({ name: 'api', groups: [], handlers: ['fetch'], hasModules: true, compatibilityDate: date, compatibilityFlags: ['nodejs_compat'], usageModel: 'standard', bindings: [], workersDev: false, previewsEnabled: false, logsEnabled: false, samplingRate: 1, logpush: false, deployedOn: null, listed: true, deployments: [] });
    const tf = () => defaultConfig().thresholds;
    expect(deprecationFindings(NOW, [meta('2026-09-01')], tf).map((f) => f.code)).toEqual(['redundant-flags']);
    expect(deprecationFindings(NOW, [meta('2026-07-01')], tf)).toEqual([]);
  });
});

describe('scan cost with every module on', () => {
  it('stays within 42 subrequests on Free', async () => {
    vi.stubGlobal('fetch', fakeFetch().fn);
    const e = newEnv();
    await upsertAccount(e.DB, { id: 'acc1' }, NOW).run();
    const config = defaultConfig();
    config.modules.access = true;
    config.modules.incidents = true;
    await setSettings(e.DB, { config: JSON.stringify(config) }).run();
    await setAccountState(e.DB, 'acc1', {}).run();
    const r = await runScan(e, NOW, { account: 'acc1' });
    expect(r.subrequests).toBeLessThanOrEqual(42);
    expect(r.d1Queries).toBeLessThan(50);
  });
});

describe('e-mail subjects', () => {
  it('stay on one line even when an account name contains a line break', async () => {
    const { sendEmail } = await import('../src/worker/notify');
    const sent: { subject: string }[] = [];
    const e = newEnv({ EMAIL_FROM: 'a@example.com', DIGEST_TO: 'me@example.com', EMAIL: { send: async (m) => void sent.push(m) } });
    await sendEmail(e, ['me@example.com'], 'Ambersight · Evil\r\nBcc: x@example.com: 1 Worker needs attention', { html: '', text: '' });
    expect(sent[0].subject).toBe('Ambersight · Evil Bcc: x@example.com: 1 Worker needs attention');
  });
});
