// Requests whose body is valid JSON but not an object, and more accounts than one page of Cloudflare's
// answer holds: each gets a plain answer, never a server error or a silently shorter list.
// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="node" />
import { timingSafeEqual } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { login } from '../src/worker/auth';
import { CfClient } from '../src/worker/cf';
import { listAccounts, upsertAccount } from '../src/worker/db';
import type { Env } from '../src/worker/env';
import worker, { usageBuffer } from '../src/worker/index';
import { createD1 } from './d1';
import { fakeFetch, NOW } from './fixtures';

const subtle = crypto.subtle as unknown as { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b));

const PASS = 'correct horse battery';
const ORIGIN = 'https://ambersight.example';
const background: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => void background.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;

afterEach(async () => {
  await Promise.allSettled(background.splice(0));
  vi.unstubAllGlobals();
  usageBuffer.reset();
});

async function ready() {
  const env: Env = { DB: createD1(), ASSETS: {} as Fetcher, CF_API_TOKEN: 't', ADMIN_PASSPHRASE: PASS };
  await upsertAccount(env.DB, { id: 'acc1', name: 'One' }, NOW).run();
  const r = await login(env, PASS, '1.1.1.1');
  if (!r.ok) throw new Error(r.error);
  const cookie = r.cookie.split(';')[0];
  const send = (method: string, path: string, body: string) => worker.fetch(new Request(`${ORIGIN}${path}`, {
    method, body, headers: { Cookie: cookie, Origin: ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.1.1.1' },
  }), env, ctx);
  return { env, send };
}

/** `count` accounts, given out as Cloudflare does: a page at a time, at most 50. */
function manyAccounts(count: number) {
  const all = Array.from({ length: count }, (_, i) => ({ id: `acc${i + 1}`, name: `Account ${i + 1}` }));
  const asked: string[] = [];
  const other = fakeFetch();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!url.pathname.endsWith('/client/v4/accounts')) return other.fn(input, init);
    asked.push(url.search);
    const size = Math.min(50, Number(url.searchParams.get('per_page') ?? 20));
    const page = Number(url.searchParams.get('page') ?? 1);
    return new Response(JSON.stringify({
      success: true, errors: [], result: all.slice((page - 1) * size, page * size),
      result_info: { page, per_page: size, count: size, total_count: count, total_pages: Math.ceil(count / size) },
    }));
  });
  return { all, asked };
}

describe('a JSON body that is not an object', () => {
  const ROUTES: [string, string][] = [
    ['POST', '/api/login'], ['POST', '/api/login/passkey'], ['POST', '/api/login/link'], ['POST', '/api/login/link/confirm'],
    ['POST', '/api/scan'], ['PUT', '/api/accounts'], ['POST', '/api/findings/x/snooze'], ['POST', '/api/findings/bulk'],
    ['PUT', '/api/config'], ['POST', '/api/notify/test'], ['POST', '/api/tokens'], ['POST', '/api/passphrase'],
    ['POST', '/api/personal-data/preview'], ['POST', '/api/personal-data/remove'], ['POST', '/api/passkeys/options'],
    ['POST', '/api/passkeys'], ['POST', '/api/passkeys/x/remove'], ['POST', '/api/sessions/end-others'], ['POST', '/api/setup/complete'],
  ];
  it.each(ROUTES)('is not a server error: %s %s', async (method, path) => {
    vi.stubGlobal('fetch', fakeFetch().fn);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { send } = await ready();
    for (const body of ['null', '[]', '7', '"text"', '{']) expect((await send(method, path, body)).status, body).toBeLessThan(500);
    logged.mockRestore();
  });
});

describe('a token that sees many accounts', () => {
  it('lists every one of them, not the first page', async () => {
    const { all, asked } = manyAccounts(120);
    expect(await CfClient.accounts('t')).toEqual(all);
    expect(asked).toHaveLength(3);
  });

  it('asks once when one page holds them all', async () => {
    for (const count of [1, 49, 50]) {
      const { all, asked } = manyAccounts(count);
      expect(await CfClient.accounts('t')).toEqual(all);
      expect(asked, `${count} accounts`).toHaveLength(1);
    }
  });

  it('can watch an account past the first page', async () => {
    manyAccounts(120);
    const { env, send } = await ready();
    expect((await send('PUT', '/api/accounts', JSON.stringify({ ids: ['acc1', 'acc21', 'acc101'] }))).status).toBe(200);
    expect((await listAccounts(env.DB)).map((a) => a.id).sort()).toEqual(['acc1', 'acc101', 'acc21']);
  });

  it('says so when more are chosen than can be watched, instead of leaving some out', async () => {
    const { all } = manyAccounts(120);
    const { env, send } = await ready();
    const ids = all.slice(0, 51).map((a) => a.id);
    const res = await send('PUT', '/api/accounts', JSON.stringify({ ids }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining('50') });
    expect((await send('POST', '/api/setup/complete', JSON.stringify({ timeZone: 'UTC', accountIds: ids, confirmReadOnly: true }))).status).toBe(400);
    expect((await listAccounts(env.DB)).map((a) => a.id)).toEqual(['acc1']);
    expect((await send('PUT', '/api/accounts', JSON.stringify({ ids: ids.slice(0, 50) }))).status).toBe(200);
    expect(await listAccounts(env.DB)).toHaveLength(50);
  });
});

describe('overlapping saves of the watched accounts', () => {
  it('switches off an account that another save added after this one read the list', async () => {
    const empty = { workers: [], scripts: [] };
    vi.stubGlobal('fetch', fakeFetch({ fleets: { acc2: empty, acc3: empty } }).fn);
    const { env, send } = await ready();

    // The other save lands after this request read the known accounts and before it writes.
    const batch = env.DB.batch.bind(env.DB);
    let overlapped = false;
    Object.assign(env.DB, {
      batch: async (stmts: D1PreparedStatement[]) => {
        if (!overlapped && stmts.some((s) => (s as unknown as { sql: string }).sql.startsWith('INSERT INTO accounts'))) {
          overlapped = true;
          await upsertAccount(env.DB, { id: 'acc3', enabled: true }, NOW).run();
        }
        return batch(stmts);
      },
    });

    expect((await send('PUT', '/api/accounts', JSON.stringify({ ids: ['acc1', 'acc2'] }))).status).toBe(200);
    expect(overlapped).toBe(true);
    expect((await listAccounts(env.DB)).map((a) => a.id).sort()).toEqual(['acc1', 'acc2']);
  });
});
