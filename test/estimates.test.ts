// Cloudflare answers some usage queries from a sample. Such an answer is a rough estimate: whole hours
// can be missing from it. And looking whether a bucket exists is an operation, but not a use of it.
// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAccountState, upsertAccount } from '../src/worker/db';
import type { Env } from '../src/worker/env';
import { buildResources } from '../src/worker/resources';
import { runScan } from '../src/worker/scan';
import { defaultConfig } from '../src/shared/config';
import { createD1 } from './d1';
import { answer, fakeFetch, NOW, type FakeOptions } from './fixtures';

const H = 3_600_000;
const at = (hours: number) => new Date(NOW.getTime() + hours * H);
const hour = (hours: number) => `${at(hours).toISOString().slice(0, 13)}:00:00Z`;
afterEach(() => vi.unstubAllGlobals());

async function setup(): Promise<Env> {
  const DB = createD1();
  await upsertAccount(DB, { id: 'acc1' }, NOW).run();
  return { DB, ASSETS: {} as Fetcher, CF_API_TOKEN: 't', ADMIN_PASSPHRASE: 'correct horse battery' };
}

type Row = { dimensions: Record<string, string>; sum: Record<string, number>; avg?: { sampleInterval: number } };
interface Asked { dataset: string; since: string; fields: string }
/** Answers the operations of one dataset for the hours asked for, alone or combined with others, as Cloudflare does. */
const operations = (dataset: string, rows: Row[], opts: { asked?: Asked[]; refuse?: string; because?: string } = {}): FakeOptions['respond'] => (path, body) => {
  if (path !== '/graphql' || !body.includes(dataset)) return undefined;
  const { query, variables } = JSON.parse(body) as { query: string; variables: Record<string, string> };
  const accounts: Record<string, Row[]> = {};
  const parts = [...query.matchAll(/(?:(\w+): )?(\w+)\(limit: \d+, filter: \{ datetime_geq: \$(\w+), datetime_lt: \$until \}\) \{([^]*?)\n {10}\}/g)];
  for (const [, alias, name, since, fields] of parts) {
    const mine = name === dataset;
    if (mine) {
      opts.asked?.push({ dataset, since: variables[since], fields });
      if (opts.refuse && fields.includes(opts.refuse)) return new Response(JSON.stringify({ data: null, errors: [{ message: opts.because ?? `unknown field "${opts.refuse}"` }] }));
    }
    accounts[alias ?? name] = !mine ? [] : rows
      .filter((r) => Date.parse(r.dimensions.datetimeHour) >= Date.parse(variables[since]) && Date.parse(r.dimensions.datetimeHour) < Date.parse(variables.until))
      .map(({ avg, ...r }) => (fields.includes('sampleInterval') ? { ...r, avg: avg ?? { sampleInterval: 1 } } : r));
  }
  return new Response(JSON.stringify({ data: { viewer: { accounts: [accounts] } }, errors: null }));
};

describe('usage that Cloudflare estimated from a sample', () => {
  const KV = 'kvOperationsAdaptiveGroups';
  /** 57 reads in every hour, or what a sample makes of it: [reads, sample interval], null = nothing. */
  const kv = (hours: number[], rough: Record<number, [number, number] | null> = {}): Row[] => hours.flatMap((h) => {
    const [requests, sampleInterval] = rough[h] === undefined ? [57, 1] : rough[h] ?? [0, 0];
    return requests ? [{ dimensions: { namespaceId: 'ns-used', datetimeHour: hour(h), actionType: 'read' }, sum: { requests }, avg: { sampleInterval } }] : [];
  });
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const scan = async (e: Env, hours: number, rows: Row[], opts: Parameters<typeof operations>[2] = {}) => {
    // Requests up to the last hour: without them every scan reads two days back.
    vi.stubGlobal('fetch', fakeFetch({ hourly: [{ scriptName: 'api', datetimeHour: hour(hours - 1), requests: 5, errors: 0 }], respond: operations(KV, rows, opts) }).fn);
    await runScan(e, at(hours), { account: 'acc1', force: true });
  };
  /** Stored reads by hour, in both tables, which must agree. */
  const stored = async (e: Env, from: number, to: number) => {
    const of = async (sql: string) => new Map((await e.DB.prepare(sql).all<{ hour: string; n: number }>()).results.map((r) => [r.hour, r.n]));
    const byResource = await of(`SELECT hour, reads AS n FROM resource_hourly WHERE resource = 'ns-used'`);
    const total = await of(`SELECT hour, value AS n FROM quota_hourly WHERE metric = 'kv.read'`);
    expect([...total]).toEqual([...byResource]);
    return range(from, to).map((h) => byResource.get(hour(h)) ?? 0);
  };
  /** The inventory is known, and every hour up to the last one was read exactly. */
  const known = async () => {
    const e = await setup();
    vi.stubGlobal('fetch', fakeFetch().fn);
    await runScan(e, NOW, { account: 'acc1', force: true });
    await scan(e, 0.1, kv(range(-50, 0)));
    expect(await stored(e, -3, -1)).toEqual([57, 57, 57]);
    return e;
  };
  const sampled = { [-1]: [4000, 1000], 0: [3000, 1000], 1: null, 2: [93_000, 1000], 3: [100, 100] } as Record<number, [number, number] | null>;

  it('does not replace an exact hour, and stands in for one that was not read yet', async () => {
    const e = await known();
    await scan(e, 6, kv(range(-50, 6), sampled));
    expect(await stored(e, -3, 5)).toEqual([57, 57, 57, 3000, 0, 93_000, 100, 57, 57]);
  });

  it('is replaced by the exact numbers as soon as Cloudflare gives them', async () => {
    const e = await known();
    await scan(e, 6, kv(range(-50, 6), sampled));
    await scan(e, 7, kv(range(-50, 7)));
    expect(await stored(e, -3, 6)).toEqual(Array(10).fill(57));
    expect(JSON.parse((await getAccountState(e.DB, 'acc1')).ops_rough ?? '{}')).toEqual({});
  });

  it('is corrected in the daily totals too', async () => {
    const e = await known();
    await scan(e, 6, kv(range(-50, 6)));
    // 9 November is added up in this scan, at 02:20, with one hour of it from a sample.
    await scan(e, 14, kv(range(-50, 14), { 8: [40_000, 1000] }));
    const day = async () => (await e.DB.prepare(`SELECT value FROM quota_daily WHERE metric = 'kv.read' AND day = '2026-11-09'`).first<{ value: number }>())?.value;
    expect(await day()).toBe(23 * 57 + 40_000);
    await scan(e, 15, kv(range(-50, 15)));
    expect(await day()).toBe(24 * 57);
  });

  it('counts for an hour that was read before it was over', async () => {
    const e = await known();
    await scan(e, 1, [...kv(range(-50, 0)), { dimensions: { namespaceId: 'ns-used', datetimeHour: hour(1), actionType: 'read' }, sum: { requests: 2 } }]);
    expect(await stored(e, 1, 1)).toEqual([2]);
    await scan(e, 2, kv(range(-50, 2), { 1: [60, 10] }));
    expect(await stored(e, 1, 1)).toEqual([60]);
  });

  it('is not what a slightly uneven answer is', async () => {
    const e = await known();
    const late = kv(range(-50, 1)).map((r) => (r.dimensions.datetimeHour === hour(-1) ? { ...r, sum: { requests: 58 }, avg: { sampleInterval: 1.38 } } : r));
    await scan(e, 1, late);
    expect(await stored(e, -1, -1), 'rows Cloudflare added late').toEqual([58]);
    expect((await getAccountState(e.DB, 'acc1')).ops_rough ?? '{}').toBe('{}');
  });

  it('is asked about again once, and then once a day, where Cloudflare has nothing better', async () => {
    const e = await known();
    const busy = kv(range(-50, 40)).map((r) => (Date.parse(r.dimensions.datetimeHour) >= Date.parse(hour(0)) ? { ...r, avg: { sampleInterval: 17 } } : r));
    const from: number[] = [];
    for (const h of [3, 4, 5, 6, 29, 30]) {
      const asked: Asked[] = [];
      await scan(e, h, busy, { asked });
      from.push(Math.round((Date.parse(asked[0].since) - Date.parse(hour(0))) / H));
    }
    // At 4 also the hours of the first rough answer, 0 to 2. Then as far back as always, and a day later all of them.
    // The hours 6 to 28 were new then, so they are asked for once more too.
    expect(from).toEqual([-2, 0, 2, 3, 0, 6]);
    expect(await stored(e, 0, 5)).toEqual(Array(6).fill(57));
  });

  /** Which requests of a scan asked how exact the answer is, on an account whose dataset refuses that. */
  const refusing = async (because?: string) => {
    const e = await setup();
    vi.stubGlobal('fetch', fakeFetch().fn);
    await runScan(e, NOW, { account: 'acc1', force: true });
    return { e, run: async (h: number) => {
      const asked: Asked[] = [];
      await scan(e, h, kv(range(-50, h)), { asked, refuse: 'sampleInterval', because });
      return asked.map((a) => a.fields.includes('sampleInterval'));
    } };
  };

  it('is asked for once more where the hour had just ended when it was read', async () => {
    const e = await known();
    // Cloudflare is still counting the last hour, and the next answer is a sample: neither is the number to keep.
    // Six hours between the scans, so that no other rule reads the hour a third time.
    await scan(e, 1, kv(range(-50, 1), { 0: [30, 1] }));
    await scan(e, 7, kv(range(-50, 7), { 0: [600, 100] }));
    expect(await stored(e, -1, 1), 'the rough number does not replace it').toEqual([57, 30, 57]);
    await scan(e, 13, kv(range(-50, 13)));
    expect(await stored(e, -1, 12)).toEqual(Array(14).fill(57));
    expect(JSON.parse((await getAccountState(e.DB, 'acc1')).ops_rough ?? '{}')).toEqual({});
  });

  // R2 has no averages at all, so there the answer names the group and not the field in it.
  it.each(['unknown field "avg"', 'unknown field "sampleInterval"'])('is not told apart where the dataset does not say (%s), and costs nothing else', async (because) => {
    const { e, run } = await refusing(because);
    const first = await run(1);
    expect(first[0]).toBe(true);
    expect(first.at(-1), 'read without it in the same scan').toBe(false);
    expect(await stored(e, -3, 0), 'still by type of operation').toEqual([57, 57, 57, 57]);
    expect(await run(2)).toEqual([false]);
    expect(await run(30)).toEqual([false]);
    expect((await run(24 * 8))[0], 'asked again after a week').toBe(true);
    expect((await getAccountState(e.DB, 'acc1')).ops_unavailable ?? '').toBe('');
  });

  it('costs one day of detail at most where Cloudflare refuses it without saying why', async () => {
    const { e, run } = await refusing('query is not allowed');
    await run(1);
    const total = async (h: number) => (await e.DB.prepare(`SELECT ops, reads FROM resource_hourly WHERE resource = 'ns-used' AND hour = ?1`).bind(hour(h)).first<{ ops: number; reads: number | null }>());
    expect(await total(0), 'read, but not by type').toEqual({ ops: 57, reads: null });
    expect(await run(27)).toEqual([false]);
    expect(await total(26)).toEqual({ ops: 57, reads: 57 });
  });
});

describe('looking whether a bucket exists', () => {
  const R2 = 'r2OperationsAdaptiveGroups';
  const row = (bucketName: string, actionType: string, requests = 2): Row => ({ dimensions: { bucketName, datetimeHour: hour(0), actionType }, sum: { requests } });
  const run = async (rows: Row[], refuse?: string, because?: string) => {
    const e = await setup();
    const ops = operations(R2, rows, { refuse, because });
    const respond: FakeOptions['respond'] = (path, body, q, headers) => {
      if (path === '/accounts/acc1/r2/buckets') return answer({ buckets: headers.get('cf-r2-jurisdiction') ? [] : ['checked', 'read', 'both', 'listed'].map((name) => ({ name })) });
      return ops!(path, body, q, headers);
    };
    for (const h of [0, 1]) {
      vi.stubGlobal('fetch', fakeFetch({ respond }).fn);
      await runScan(e, at(h), { account: 'acc1', force: true });
    }
    const { resources } = await buildResources(e.DB, 'acc1', defaultConfig(), at(1));
    return { e, used: Object.fromEntries(resources.filter((r) => r.kind === 'r2').map((r) => [r.name, r.lastActiveHour])) };
  };

  // The second is what Cloudflare answers: it does not say for R2 how exact the numbers are.
  it.each([[undefined, undefined], ['sampleInterval', 'unknown field "avg"']])('is not a use of it, so an unused one stays unused (refused: %s)', async (refuse, because) => {
    const { e, used } = await run([
      row('checked', 'HeadBucket'), row('checked', 'GetBucketCors'),
      // Seen on a live account on 2026-12-26, and not in Cloudflare's list of R2 operations.
      row('checked', 'ReportUsageSummary'), row('checked', 'GetBucketNotificationConfiguration'), row('checked', 'GetBucketSippyConfiguration'),
      row('read', 'GetObject'), row('both', 'HeadBucket'), row('both', 'HeadObject'), row('listed', 'ListObjects')], refuse, because);
    expect(used).toEqual({ checked: null, read: hour(0), both: hour(0), listed: hour(0) });
    // It is an operation all the same, and billed as one.
    const { results } = await e.DB.prepare(`SELECT resource, ops FROM resource_hourly WHERE kind = 'r2' ORDER BY resource`).all<{ resource: string; ops: number }>();
    expect(results.map((r) => [r.resource, r.ops])).toEqual([['both', 4], ['checked', 10], ['listed', 2], ['read', 2]]);
  });

  it('counts as one where Cloudflare does not say which operation it was', async () => {
    const { used } = await run([row('checked', 'HeadBucket')], 'actionType');
    expect(used.checked).toBe(hour(0));
  });
});
