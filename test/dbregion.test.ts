// The setup wizard's check of where D1 runs: which region is near a visitor, when it is worth moving the
// database, and that the answer costs no extra trip to it.
// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DB_REGIONS, databasePlace, FAR_MS, nearestRegion } from '../src/shared/dbRegion';
import type { SetupStatus } from '../src/shared/types';
import { login } from '../src/worker/auth';
import type { Env } from '../src/worker/env';
import worker, { usageBuffer } from '../src/worker/index';
import { metered } from '../src/worker/meter';
import { createD1 } from './d1';
import { fakeFetch } from './fixtures';

const subtle = crypto.subtle as unknown as { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  usageBuffer.reset();
});

describe('nearestRegion', () => {
  it.each([
    ['Lisbon', 'EU', '-9.1', 'WEUR'], ['Prague', 'EU', '14.4', 'WEUR'], ['Warsaw', 'EU', '21.0', 'EEUR'],
    ['New York', 'NA', '-74.0', 'ENAM'], ['San Francisco', 'NA', '-122.4', 'WNAM'],
    ['São Paulo', 'SA', '-46.6', 'ENAM'], ['Lagos', 'AF', '3.4', 'WEUR'],
    ['Dubai', 'AS', '55.3', 'EEUR'], ['Singapore', 'AS', '103.8', 'APAC'], ['Sydney', 'OC', '151.2', 'OC'],
  ])('%s', (_city, continent, longitude, region) => {
    expect(nearestRegion({ continent, longitude })).toBe(region);
  });

  it('does without a longitude, and gives nothing without a continent', () => {
    expect(nearestRegion({ continent: 'EU' })).toBe('WEUR');
    expect(nearestRegion({ continent: 'NA', longitude: '' })).toBe('ENAM');
    expect(nearestRegion({ continent: 'T1' })).toBeNull();
    expect(nearestRegion(undefined)).toBeNull();
  });
});

describe('databasePlace', () => {
  const prague = { continent: 'EU', longitude: '14.4' };

  it('calls a database far only when it is slow and another region should be closer', () => {
    expect(databasePlace({ region: 'WNAM', fastestMs: 160.4 }, prague)).toEqual({ region: 'WNAM', ms: 160, suggested: 'WEUR', far: true });
    expect(databasePlace({ region: 'WNAM', fastestMs: FAR_MS }, prague)?.far).toBe(true);
    expect(databasePlace({ region: 'EEUR', fastestMs: FAR_MS - 1 }, prague)?.far).toBe(false);
    // Johannesburg: slow, and there is nothing better.
    expect(databasePlace({ region: 'WEUR', fastestMs: 170 }, { continent: 'AF', longitude: '28' })?.far).toBe(false);
    expect(databasePlace({ region: 'WNAM', fastestMs: 160 }, undefined)).toMatchObject({ suggested: null, far: false });
  });

  it('says nothing when D1 does not say where it runs', () => {
    expect(databasePlace({ region: null, fastestMs: 1 }, prague)).toBeNull();
    expect(databasePlace({ region: 'constructor', fastestMs: 1 }, prague)).toBeNull();
    expect(databasePlace({ region: 'WEUR', fastestMs: null }, prague)).toBeNull();
    expect(databasePlace(undefined, prague)).toBeNull();
  });
});

/** The test database, answering like a remote one: with its region, and after `delays` of fake time. */
function remote(region: string, delays: number[]) {
  const db = createD1();
  let calls = 0;
  const travel = () => vi.setSystemTime(Date.now() + delays[Math.min(calls++, delays.length - 1)]);
  const from = <T>(r: T): T => ({ ...r, meta: { ...(r as { meta: object }).meta, served_by_region: region } });
  type S = D1PreparedStatement & { inner?: D1PreparedStatement };
  const wrap = (s: S): S => new Proxy(s, {
    get(target, prop) {
      if (prop === 'inner') return target;
      if (prop === 'bind') return (...a: unknown[]) => wrap(target.bind(...a) as S);
      if (prop === 'all' || prop === 'run') return async () => { travel(); return from(await target[prop]()); };
      const v = Reflect.get(target, prop);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') return (sql: string) => wrap(target.prepare(sql) as S);
      if (prop === 'batch') return async (list: S[]) => { travel(); return (await target.batch(list.map((s) => s.inner ?? s))).map(from); };
      const v = Reflect.get(target, prop);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { db: proxy, calls: () => calls };
}

describe('the meter', () => {
  it('keeps the region and the quickest call', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { db, meter } = metered(remote('WEUR', [300, 25, 40]).db);
    expect(meter).toMatchObject({ region: null, fastestMs: null });
    await db.prepare('SELECT 1').all();
    await db.prepare('SELECT 1').first();
    await db.batch([db.prepare('SELECT 1')]);
    expect(meter).toMatchObject({ region: 'WEUR', fastestMs: 25, ms: 365 });
  });
});

describe('GET /api/setup', () => {
  async function ask(cf: object | undefined, region: string, delays: number[]) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.stubGlobal('fetch', fakeFetch().fn);
    const { db, calls } = remote(region, delays);
    const e: Env = { DB: db, ASSETS: {} as Fetcher, CF_API_TOKEN: 't', ADMIN_PASSPHRASE: 'correct horse battery' };
    const signed = await login(e, 'correct horse battery', '1.1.1.1');
    if (!signed.ok) throw new Error(signed.error);
    const before = calls();
    const request = Object.assign(new Request('https://a.example/api/setup?check=local', { headers: { Cookie: signed.cookie.split(';')[0] } }), { cf });
    const res = await worker.fetch(request, e, { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext);
    return { status: (await res.json()) as SetupStatus, trips: calls() - before };
  }

  it('says how far the database is, with no trip of its own', async () => {
    const { status, trips } = await ask({ continent: 'EU', longitude: '14.4' }, 'WNAM', [160]);
    expect(status.database).toEqual({ region: 'WNAM', ms: 160, suggested: 'WEUR', far: true });
    expect(trips).toBe(2);
  });

  it('does not mind a database it cannot place', async () => {
    expect((await ask(undefined, 'WNAM', [160])).status.database).toMatchObject({ suggested: null, far: false });
    expect((await ask({ continent: 'EU' }, 'SOMEWHERE', [160])).status.database).toBeNull();
  });
});

describe('the docs', () => {
  it.each(['README.md', 'docs/configuration.md'])('%s lists every region with its location hint', (file) => {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    for (const [code, name] of Object.entries(DB_REGIONS)) expect(text).toMatch(new RegExp(`\\| ${name} \\| \`${code.toLowerCase()}\``));
  });
});
