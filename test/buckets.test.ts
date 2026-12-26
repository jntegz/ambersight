// R2 buckets in a jurisdiction (EU, US): Cloudflare lists them only when asked for that jurisdiction,
// and one may share its name with a bucket outside it. They are two buckets, everywhere.
// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../src/shared/config';
import { cleanupFor } from '../src/shared/findings';
import type { Finding } from '../src/shared/types';
import { buildAnalytics } from '../src/worker/analytics';
import { getAccountState, setAccountState, upsertAccount } from '../src/worker/db';
import type { Env } from '../src/worker/env';
import { buildResources } from '../src/worker/resources';
import { runScan } from '../src/worker/scan';
import { createD1 } from './d1';
import { answer, down, fakeFetch, NOW, refused, type FakeOptions } from './fixtures';

const H = 3_600_000;
const at = (hours: number) => new Date(NOW.getTime() + hours * H);
type Lists = Record<string, string[] | 'down' | 'refused'>;

async function setup(): Promise<Env> {
  const DB = createD1();
  await upsertAccount(DB, { id: 'acc1' }, NOW).run();
  return { DB, ASSETS: {} as Fetcher, CF_API_TOKEN: 't', ADMIN_PASSPHRASE: 'correct horse battery' };
}
/** The buckets per jurisdiction, and the R2 bindings of the Worker "api". */
function stub(lists: Lists, bindings: Record<string, unknown>[] = [], also?: FakeOptions['respond']) {
  const asked: string[] = [];
  const respond: FakeOptions['respond'] = (path, body, q, headers) => {
    const other = also?.(path, body, q, headers);
    if (other) return other;
    if (path === '/accounts/acc1/workers/scripts/api/settings') return answer({ bindings: bindings.map((b, i) => ({ type: 'r2_bucket', name: `B${i}`, ...b })) });
    if (path !== '/accounts/acc1/r2/buckets') return undefined;
    const j = headers.get('cf-r2-jurisdiction') ?? 'default';
    asked.push(j);
    const list = lists[j] ?? [];
    return list === 'down' ? down() : list === 'refused' ? refused('Access Denied') : answer({ buckets: list.map((name) => ({ name })) });
  };
  vi.stubGlobal('fetch', fakeFetch({ respond }).fn);
  return asked;
}
const scan = (e: Env, hours = 0) => runScan(e, at(hours), { account: 'acc1', force: true });
const view = async (e: Env) => (await buildResources(e.DB, 'acc1', defaultConfig(), NOW)).resources.filter((r) => r.kind === 'r2');
/** The open findings about buckets, by code. */
async function open(e: Env): Promise<Record<string, Finding>> {
  const { results } = await e.DB.prepare(`SELECT * FROM findings WHERE status = 'open' AND code LIKE '%-r2-%'`).all<Omit<Finding, 'evidence'> & { evidence: string }>();
  return Object.fromEntries(results.map((f) => [f.code, { ...f, evidence: JSON.parse(f.evidence) } as Finding]));
}

afterEach(() => vi.unstubAllGlobals());

describe('buckets in a jurisdiction', () => {
  it('are listed, with the size and last use Cloudflare reports for them', async () => {
    const e = await setup();
    stub({ default: ['media'], eu: ['media', 'private'] });
    await scan(e);
    await e.DB.batch([
      e.DB.prepare(`INSERT INTO storage_sizes (account, kind, id, bytes, objects, at) VALUES ('acc1', 'r2', 'eu_media', 5000, 7, 'x')`),
      e.DB.prepare(`INSERT INTO resource_activity (account, kind, resource, last_active_hour) VALUES ('acc1', 'r2', 'eu_media', '2026-11-09T10:00:00Z')`),
    ]);
    const rows = await view(e);
    expect(rows.map((r) => [r.id, r.name, r.jurisdiction ?? null]).sort()).toEqual([['eu_media', 'media', 'eu'], ['eu_private', 'private', 'eu'], ['media', 'media', null]]);
    expect(rows.find((r) => r.id === 'eu_media')).toMatchObject({ bytes: 5000, objects: 7, lastActiveHour: '2026-11-09T10:00:00Z' });
    expect(rows.find((r) => r.id === 'media')).toMatchObject({ bytes: null, lastActiveHour: null });
  });

  it('are matched to the Worker that binds them, not to one that binds the same name elsewhere', async () => {
    const e = await setup();
    stub({ default: ['media', 'files'], eu: ['media', 'files'] }, [{ bucket_name: 'media', jurisdiction: 'eu' }, { bucket_name: 'files' }]);
    await scan(e);
    const bound = Object.fromEntries((await view(e)).map((r) => [r.id, r.boundBy]));
    expect(bound).toEqual({ media: [], eu_media: ['api'], files: ['api'], eu_files: [] });
    expect(Object.keys(await open(e)).sort()).toEqual(['unbound-r2-eu_files', 'unbound-r2-media']);
  });

  it('are named with their jurisdiction, in the finding and in the command that deletes them', async () => {
    const e = await setup();
    stub({ default: ['media'], eu: ['media'] });
    await scan(e);
    const f = await open(e);
    expect(f['unbound-r2-media'].message).toBe('R2 bucket media is not bound to any Worker.');
    expect(f['unbound-r2-eu_media'].message).toBe('R2 bucket media (EU) is not bound to any Worker.');
    expect(f['unbound-r2-eu_media'].evidence).toMatchObject({ r2: 'media', jurisdiction: 'EU' });
    expect(cleanupFor(f['unbound-r2-media'])?.commands).toEqual(['npx wrangler r2 bucket delete media']);
    expect(cleanupFor(f['unbound-r2-eu_media'])?.commands).toEqual(['npx wrangler r2 bucket delete media --jurisdiction eu']);
  });

  it('keep their jurisdiction in what an unused Worker leaves behind', () => {
    const f = (v: string) => cleanupFor({ module: 'zombies', script: 'old', code: 'no-traffic', evidence: { leavesBehind: 'R2 bucket media (EU)', _cleanup: v } })?.commands;
    expect(f('r2:eu_media')).toEqual(['npx wrangler delete --name old', 'npx wrangler r2 bucket delete media --jurisdiction eu']);
    expect(f('r2:my_media')).toEqual(['npx wrangler delete --name old', 'npx wrangler r2 bucket delete my_media']);
    expect(f('r2:eu_$(curl)')).toEqual(['npx wrangler delete --name old']);
  });

  it('are named with it on the storage chart too', async () => {
    const e = await setup();
    stub({ default: [], eu: ['media'] });
    await scan(e);
    await e.DB.prepare(`INSERT INTO storage_daily (account, kind, id, day, bytes) VALUES ('acc1', 'r2', 'eu_media', '2026-11-08', 6000)`).run();
    expect((await buildAnalytics(e, 'acc1', '30d', NOW)).storage.map((s) => s.label)).toEqual(['media (EU)']);
  });
});

describe('the use of a bucket in a jurisdiction', () => {
  const DAY = 24;
  const message = async (e: Env, code: string) => (await open(e))[code]?.message;
  const sinces = async (e: Env) => JSON.parse((await getAccountState(e.DB, 'acc1')).ops_since ?? '{}') as Record<string, string>;
  /** R2 operations, per scan: none, or some in the hour before it on these buckets. */
  const ops = (hours: number, ...used: string[]): FakeOptions['respond'] => (path, body) => {
    if (path !== '/graphql' || !body.includes('r2OperationsAdaptiveGroups')) return undefined;
    const alias = (JSON.parse(body) as { query: string }).query.match(/(\w+): r2OperationsAdaptiveGroups/)?.[1] ?? 'r2OperationsAdaptiveGroups';
    const rows = used.map((bucketName) => ({ dimensions: { bucketName, datetimeHour: `${at(hours - 1).toISOString().slice(0, 13)}:00:00Z`, actionType: 'GetObject' }, sum: { requests: 5 } }));
    return new Response(JSON.stringify({ data: { viewer: { accounts: [{ [alias]: rows }] } }, errors: null }));
  };
  const day = async (e: Env, hours: number, lists: Lists, ...used: string[]) => {
    stub(lists, [], ops(hours, ...used));
    await scan(e, hours);
  };

  it('is not taken for none after an update, however long the other buckets are known', async () => {
    const e = await setup();
    const lists = { default: ['plain'], eu: ['media'] };
    await day(e, 0, lists);
    await day(e, 1, lists);
    // As an older version left it: R2 known for 40 days, and nothing about the bucket in the EU.
    await setAccountState(e.DB, 'acc1', { ops_since: JSON.stringify({ r2: at(-40 * DAY).toISOString() }) }).run();
    expect((await view(e)).map((r) => [r.id, r.activity])).toEqual(expect.arrayContaining([['plain', 'quiet'], ['eu_media', 'unknown']]));
    await day(e, 27, lists);
    expect(await message(e, 'unbound-r2-plain')).toContain('No operations in the last 30 days');
    expect(await message(e, 'unbound-r2-eu_media')).toBe('R2 bucket media (EU) is not bound to any Worker.');
    // Since the hour that scan read back to (two days), not since the 40 days of the others.
    expect((await sinces(e))['r2-jurisdiction']).toBe(`${at(27 - 48).toISOString().slice(0, 13)}:00:00.000Z`);
    // From there on it is known, like the rest.
    const first = await sinces(e);
    await day(e, 28, lists);
    expect(await sinces(e)).toEqual(first);
  });

  it('is kept while no list has the bucket yet', async () => {
    const e = await setup();
    await day(e, 0, { default: ['plain'] });
    await day(e, 1, { default: ['plain'] }, 'us_logs');
    await e.DB.prepare(`INSERT INTO storage_sizes (account, kind, id, bytes, at) VALUES ('acc1', 'r2', 'us_logs', 1, ?1)`).bind(at(1).toISOString()).run();
    await e.DB.prepare(`DELETE FROM resources WHERE id = 'us_logs'`).run();
    await day(e, 27, { default: ['plain'], us: ['logs'] });
    expect((await view(e)).find((r) => r.id === 'us_logs')?.lastActiveHour).toBe(`${at(0).toISOString().slice(0, 13)}:00:00Z`);
  });
});

describe('a jurisdiction that cannot be read', () => {
  it('hides nothing that was known', async () => {
    const e = await setup();
    stub({ default: ['media'], eu: ['private'] });
    await scan(e);
    for (const [i, answerOf] of (['down', 'refused'] as const).entries()) {
      stub({ default: ['media'], eu: answerOf });
      await scan(e, 27 * (i + 1));
      expect((await view(e)).map((r) => r.id).sort(), answerOf).toEqual(['eu_private', 'media']);
      expect(Object.keys(await open(e)).sort(), answerOf).toEqual(['unbound-r2-eu_private', 'unbound-r2-media']);
    }
  });

  it('does not stop the other buckets from being read when it never held any', async () => {
    const e = await setup();
    stub({ default: ['media'], eu: 'refused' });
    const r = await scan(e);
    expect((await view(e)).map((x) => x.id)).toEqual(['media']);
    expect(r.warnings.join(' ')).not.toContain('R2');
  });
});

describe('the calls it takes', () => {
  it('are one for the EU, and one more only for a jurisdiction the account uses', async () => {
    const e = await setup();
    const first = stub({ default: ['media'] });
    await scan(e);
    expect(first.sort()).toEqual(['default', 'eu']);
    await e.DB.prepare(`INSERT INTO storage_sizes (account, kind, id, bytes, at) VALUES ('acc1', 'r2', 'us_logs', 1, 'x'), ('acc1', 'r2', 'odd_name', 1, 'x')`).run();
    const second = stub({ default: ['media'], us: ['logs'] });
    await scan(e, 27);
    expect(second.sort()).toEqual(['default', 'eu', 'us']);
    expect((await view(e)).map((r) => r.id).sort()).toEqual(['media', 'us_logs']);
  });
});

describe('bindings stored by an older version, without their jurisdiction', () => {
  it('keep a bucket of that name from being called unused until they are read again', async () => {
    const e = await setup();
    stub({ default: ['media'], eu: ['private', 'media'] }, [{ bucket_name: 'private', jurisdiction: 'eu' }, { bucket_name: 'media', jurisdiction: 'eu' }]);
    await scan(e);
    await e.DB.prepare(`UPDATE workers SET bindings = '[{"type":"r2_bucket","name":"B0","target":"private"},{"type":"r2_bucket","name":"B1","target":"media"}]' WHERE name = 'api'`).run();
    const bound = Object.fromEntries((await view(e)).map((r) => [r.id, r.boundBy]));
    expect(bound).toEqual({ media: ['api'], eu_media: ['api'], eu_private: ['api'] });
  });
});
