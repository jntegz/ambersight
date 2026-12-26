// A settings save from a page opened before another change is refused, not written over that change.
// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="node" />
import { timingSafeEqual } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { Config } from '../src/shared/config';
import { login } from '../src/worker/auth';
import { configFrom, getSettings } from '../src/worker/db';
import type { Env } from '../src/worker/env';
import worker, { usageBuffer } from '../src/worker/index';
import { createD1 } from './d1';

const subtle = crypto.subtle as unknown as { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b));

const PASS = 'correct horse battery';
const ORIGIN = 'https://ambersight.example';
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

afterEach(() => usageBuffer.reset());

async function open() {
  const env: Env = { DB: createD1(), ASSETS: {} as Fetcher, CF_API_TOKEN: 't', ADMIN_PASSPHRASE: PASS };
  const r = await login(env, PASS, '1.1.1.1');
  if (!r.ok) throw new Error(r.error);
  const headers = { Cookie: r.cookie.split(';')[0], Origin: ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.1.1.1' };
  const load = async () => (await (await worker.fetch(new Request(`${ORIGIN}/api/config`, { headers }), env, ctx)).json()) as Config;
  const save = (body: unknown) => worker.fetch(new Request(`${ORIGIN}/api/config`, { method: 'PUT', body: JSON.stringify(body), headers }), env, ctx);
  const stored = async () => configFrom(await getSettings(env.DB));
  return { env, load, save, stored };
}

describe('saving settings from two tabs', () => {
  it('refuses a save that started from settings changed since, and keeps the newer ones', async () => {
    const { load, save, stored } = await open();
    const tabA = await load();
    const tabB = await load();
    expect((await save({ ...tabB, retentionDays: 14, base: tabB })).status).toBe(200);

    const res = await save({ ...tabA, mutedChecks: ['errors:error-rate'], base: tabA });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'config_changed' });
    expect(await stored()).toMatchObject({ retentionDays: 14, mutedChecks: [] });

    // The same change made from the settings in force goes through, and keeps the other tab's change.
    const fresh = await load();
    expect((await save({ ...fresh, mutedChecks: ['errors:error-rate'], base: fresh })).status).toBe(200);
    expect(await stored()).toMatchObject({ retentionDays: 14, mutedChecks: ['errors:error-rate'] });
  });

  it('refuses the later of two saves that both passed the check and are written at the same moment', async () => {
    const { env, load, save, stored } = await open();
    const both = await load();
    // The other tab's save lands after this one compared the settings and before it writes them.
    const batch = env.DB.batch.bind(env.DB);
    let overtaken = false;
    Object.assign(env.DB, {
      batch: async (stmts: D1PreparedStatement[]) => {
        if (!overtaken && stmts.some((s) => (s as unknown as { sql: string }).sql.includes('INTO settings'))) {
          overtaken = true;
          expect((await save({ ...both, retentionDays: 14, base: both })).status).toBe(200);
        }
        return batch(stmts);
      },
    });
    const res = await save({ ...both, mutedChecks: ['errors:error-rate'], base: both });
    expect(overtaken).toBe(true);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'config_changed' });
    expect(await stored()).toMatchObject({ retentionDays: 14, mutedChecks: [] });
  });

  it('accepts the first save of an install, and one that names no base', async () => {
    const { load, save, stored } = await open();
    const first = await load();
    expect((await save({ ...first, retentionDays: 21, base: first })).status).toBe(200);
    expect((await save({ ...first, retentionDays: 28 })).status).toBe(200);
    expect((await stored()).retentionDays).toBe(28);
  });
});
