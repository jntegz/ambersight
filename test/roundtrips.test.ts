// How often a dashboard request goes to D1. Every call is a round trip to wherever the database runs,
// so these limits decide how fast the pages are for someone far from it. Also: what comes along with
// the session is only ever used for a valid one.
// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="node" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { timingSafeEqual } from 'node:crypto';
import { COOKIE, login } from '../src/worker/auth';
import { setSettings, upsertAccount } from '../src/worker/db';
import { defaultConfig } from '../src/shared/config';
import type { Env } from '../src/worker/env';
import worker, { usageBuffer } from '../src/worker/index';
import { runScan } from '../src/worker/scan';
import { createD1 } from './d1';
import { fakeFetch, NOW } from './fixtures';

const subtle = crypto.subtle as unknown as { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b));

const PASS = 'correct horse battery';

/** Counts calls to D1 the way they travel: a batch is one, and so is a statement run on its own. */
function counted(db: D1Database) {
  const trips: string[][] = [];
  type S = D1PreparedStatement & { sql: string };
  const wrap = (s: S): S => new Proxy(s, {
    get(target, prop) {
      if (prop === 'bind') return (...a: unknown[]) => wrap(target.bind(...a) as S);
      if (prop === 'inner') return target;
      const v = Reflect.get(target, prop);
      if (typeof v !== 'function') return v;
      return (...a: unknown[]) => {
        if (prop === 'all' || prop === 'run' || prop === 'first') trips.push([target.sql]);
        return v.apply(target, a);
      };
    },
  });
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') return (sql: string) => wrap(target.prepare(sql) as S);
      if (prop === 'batch') {
        return (list: (S & { inner?: S })[]) => {
          const inner = list.map((s) => s.inner ?? s);
          trips.push(inner.map((s) => s.sql));
          return target.batch(inner);
        };
      }
      const v = Reflect.get(target, prop);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { db: proxy, trips };
}

async function setup() {
  const { db, trips } = counted(createD1());
  const e: Env = { DB: db, ASSETS: {} as Fetcher, CF_API_TOKEN: 't', ADMIN_PASSPHRASE: PASS };
  await upsertAccount(db, { id: 'acc1', name: 'Test account' }, new Date('2026-11-01T00:00:00Z')).run();
  await setSettings(db, { setup_done: '1', config: JSON.stringify(defaultConfig()) }).run();
  await runScan(e, NOW, { account: 'acc1' });
  const signed = await login(e, PASS, '1.1.1.1');
  if (!signed.ok) throw new Error(signed.error);
  const cookie = signed.cookie.split(';')[0];
  /** One request, its answer, and the round trips made before that answer was ready. */
  async function ask(path: string, opts: { cookie?: string; method?: string; body?: unknown } = {}) {
    const background: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => background.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
    trips.length = 0;
    const res = await worker.fetch(new Request(`https://a.example${path}`, {
      method: opts.method ?? 'GET',
      headers: { Cookie: opts.cookie ?? cookie, ...(opts.method ? { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', Origin: 'https://a.example' } : {}) },
      ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
    }), e, ctx);
    // Storing a view happens after the answer.
    const made = trips.filter((t) => !t[0].includes('INSERT INTO view_cache') && !t[0].includes('INSERT INTO usage_daily'));
    await Promise.all(background);
    return { res, trips: made };
  }
  return { e, db, trips, cookie, ask };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  vi.stubGlobal('fetch', fakeFetch().fn);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  usageBuffer.reset();
});

describe('round trips to D1', () => {
  it.each([
    ['/api/overview?account=acc1', 2],
    ['/api/accounts', 2],
    ['/api/timeline?account=acc1&days=14', 2],
    ['/api/resources?account=acc1', 3],
    ['/api/analytics?account=acc1&range=30d', 3],
    ['/api/workers/api?account=acc1&range=7d', 3],
  ])('%s: at most %i to build it, and one once it is stored', async (path, most) => {
    const { ask } = await setup();
    const first = await ask(path);
    expect(first.res.status).toBe(200);
    expect(first.trips.length).toBeLessThanOrEqual(most);
    const again = await ask(path);
    expect(again.trips).toHaveLength(1);
    expect(await again.res.text()).toBe(await first.res.text());
  });

  it('asks once for the session and once for the settings, and says so to a signed-in browser only', async () => {
    const { ask } = await setup();
    const session = await ask('/api/session');
    expect(session.trips).toHaveLength(1);
    expect(await session.res.json()).toMatchObject({ authenticated: true, signIn: { passkeys: false } });
    const config = await ask('/api/config');
    expect(config.trips).toHaveLength(1);
    expect(config.res.headers.get('Server-Timing')).toMatch(/^d1;dur=\d+;desc="1 round trip"$/);
    for (const path of ['/api/session', '/api/config']) {
      expect((await ask(path, { cookie: '' })).res.headers.get('Server-Timing')).toBeNull();
    }
  });
});

describe('the settings page', () => {
  it('gets what this install knows by itself in two trips and no Cloudflare call', async () => {
    const { ask } = await setup();
    const cloudflare = fakeFetch();
    vi.stubGlobal('fetch', cloudflare.fn);
    const local = await ask('/api/setup?check=local');
    expect(local.res.status).toBe(200);
    expect(local.trips).toHaveLength(2);
    expect(cloudflare.calls).toEqual([]);
    expect(await local.res.json()).toMatchObject({ watched: ['acc1'], accounts: [{ id: 'acc1', name: 'Test account' }], tokenActive: false, tokenError: null });
    const whole = await ask('/api/setup');
    expect(await whole.res.json()).toMatchObject({ watched: ['acc1'], tokenActive: true, detectedPlan: 'free', writeScopes: [] });
    // Only for a session, like the whole check.
    expect((await ask('/api/setup?check=local', { cookie: '' })).res.status).toBe(401);
  });
});

describe('what comes along with the session', () => {
  it('is read only for a stored, unexpired session, and never answers without one', async () => {
    const { ask, db, cookie } = await setup();
    await ask('/api/overview?account=acc1');
    const invented = `${COOKIE}=${'a'.repeat(64)}`;
    const made = await ask('/api/overview?account=acc1', { cookie: invented });
    expect(made.res.status).toBe(401);
    expect(await made.res.json()).toEqual({ error: 'Not signed in.', code: 'not_signed_in' });
    // One trip, and every read but the session's own starts from the session row.
    expect(made.trips).toHaveLength(1);
    expect(made.trips[0].slice(1)).toHaveLength(3);
    for (const sql of made.trips[0].slice(1)) expect(sql).toMatch(/FROM sessions AS live CROSS JOIN \w+ AS t WHERE live\.id = \?1 AND live\.expires_at > \?2/);
    // A cookie that cannot be a session asks D1 nothing.
    expect((await ask('/api/overview?account=acc1', { cookie: `${COOKIE}=short` })).trips).toHaveLength(0);
    // Expired: the row is still there.
    await db.prepare(`UPDATE sessions SET expires_at = '2026-11-09T00:00:00.000Z'`).run();
    expect((await ask('/api/overview?account=acc1', { cookie })).res.status).toBe(401);
  });

  it('is not used for a session whose credential was replaced', async () => {
    const { ask, e } = await setup();
    await ask('/api/overview?account=acc1');
    e.ADMIN_PASSPHRASE = 'a different long secret';
    const { res } = await ask('/api/overview?account=acc1');
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Not signed in.', code: 'not_signed_in' });
  });

  it('does not open an account that is not watched, even with its view stored', async () => {
    const { ask, db } = await setup();
    const stored = await ask('/api/overview?account=acc1');
    expect(stored.res.status).toBe(200);
    await upsertAccount(db, { id: 'acc2', name: 'Other' }).run();
    await upsertAccount(db, { id: 'acc1', enabled: false }).run();
    const { res } = await ask('/api/overview?account=acc1');
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'unknown_account' });
  });

  it('follows a change at once: an acknowledged finding, then a saved setting', async () => {
    const { ask } = await setup();
    const overview = async () => (await (await ask('/api/overview?account=acc1')).res.json()) as { findings: { id: string }[]; workers: { name: string }[] };
    const before = await overview();
    const id = before.findings[0].id;
    expect((await ask(`/api/findings/${encodeURIComponent(id)}/acknowledge`, { method: 'POST', body: {} })).res.status).toBe(200);
    expect((await overview()).findings.map((f) => f.id)).not.toContain(id);

    const config = (await (await ask('/api/config')).res.json()) as ReturnType<typeof defaultConfig>;
    expect(before.workers.map((w) => w.name)).toContain('api');
    const { recordAttribution: _keep, ...rest } = config;
    const saved = await ask('/api/config', { method: 'PUT', body: { ...rest, scope: { include: [], exclude: ['api'] } } });
    expect(saved.res.status).toBe(200);
    expect((await overview()).workers.map((w) => w.name)).not.toContain('api');
  });

  it('stores no view for a Worker name that is not in the inventory', async () => {
    const { ask, db } = await setup();
    const { res } = await ask('/api/workers/no-such-worker?account=acc1&range=7d');
    expect(await res.json()).toMatchObject({ exists: false });
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM view_cache WHERE view LIKE 'worker-%'`).first('n')).toBe(0);
  });
});
