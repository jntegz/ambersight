// Browser-side helpers behind the charts and sizes, and how the app learns that an answer is an old
// copy from this browser. No DOM here: the pages themselves are checked in a browser.
// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { areaPath, linePath, runs } from '../web/src/lib/chartPath';

// Imported by URL: the module needs DOM types, which this project's tsconfig lacks.
const CLIENT = new URL('../web/src/lib/api.ts', import.meta.url).href;
interface Client {
  api: { overview: { (account?: string): Promise<object>; seen(account?: string): object | null }; session(): Promise<unknown> };
  bytes(n: number): string;
  onAnswerFrom(fn: (storedAt: string | null) => void): void;
  answeredAt(answer: object): number;
}
const client = async () => (vi.resetModules(), (await import(/* @vite-ignore */ CLIENT)) as Client);

afterEach(() => vi.unstubAllGlobals());

describe('a line with gaps', () => {
  const x = (i: number) => i * 10;
  const y = (v: number) => 100 - v;

  it('finds the stretches', () => {
    expect(runs([null, 1, 2, null, 3, null])).toEqual([[1, 2], [4, 4]]);
    expect(runs([1, 2, 3], 1)).toEqual([[1, 2]]);
    expect(runs([1, null], -1)).toEqual([[0, 0]]);
  });
  it('draws a value that stands alone as a dot', () => {
    expect(linePath([null, 5, null], x, y)).toBe('M10.0 95.0h0');
    expect(linePath([5, 6, null, 7], x, y)).toBe('M0.0 95.0L10.0 94.0M30.0 93.0h0');
  });
  it('fills each stretch on its own, never across the gap', () => {
    expect(areaPath([5, 6, null, 7, 8], x, y)).toBe('M0.0 95.0L10.0 94.0L10.0 100.0L0.0 100.0ZM30.0 93.0L40.0 92.0L40.0 100.0L30.0 100.0Z');
    expect(areaPath([null, null], x, y)).toBe('');
  });
});

it('the page has a message for when the app does not start, and the app removes it', () => {
  const file = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const html = file('../web/index.html');
  const main = file('../web/src/main.ts');
  // In the page itself, without a script: its policy allows none, and the app's own may be missing.
  expect(html).toMatch(/<div id="not-started"[^>]*>[^]*?<a href="\/">Reload<\/a>/);
  expect(html).toMatch(/#not-started \{[^}]*visibility: hidden;[^}]*animation: not-started 0s 5s forwards/);
  expect(html).not.toMatch(/<script(?![^>]*\ssrc=)/);
  expect(main.indexOf("getElementById('not-started')?.remove()")).toBeGreaterThan(main.indexOf('mount(App'));
});

it('writes sizes in plain digits', async () => {
  const { bytes } = await client();
  expect([0, 999, 1500, 9_960, 12_300, 99_600_000, 123_000_000].map(bytes)).toEqual(['0 B', '999 B', '1.5 KB', '10 KB', '12 KB', '100 MB', '123 MB']);
});

describe('the age of what a page shows', () => {
  afterEach(() => void vi.useRealTimers());

  it('is that of the answer, however often the page asked again without one', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-09T06:00:00Z') });
    let up = true;
    vi.stubGlobal('fetch', async () => (up ? new Response('{"id":1}') : new Response('{"error":"down"}', { status: 500 })));
    const { api, answeredAt } = await client();
    const first = await api.overview('acc1');
    vi.setSystemTime(Date.parse('2026-11-09T12:00:00Z'));
    await api.overview('acc2');
    up = false;
    await expect(api.overview('acc1')).rejects.toThrow('down');
    // Going back to the first account shows what this tab got at six.
    expect(api.overview.seen('acc1')).toBe(first);
    expect(new Date(answeredAt(api.overview.seen('acc1')!)).toISOString()).toBe('2026-11-09T06:00:00.000Z');
    expect(new Date(answeredAt(api.overview.seen('acc2')!)).toISOString()).toBe('2026-11-09T12:00:00.000Z');
  });

  it('is that of the copy when this browser answered', async () => {
    const stored = Date.parse('2026-11-08T10:00:00Z');
    vi.stubGlobal('fetch', async () => new Response('{}', { headers: { 'X-Ambersight-Offline': '1', 'X-Ambersight-Stored-At': String(stored) } }));
    const { api, answeredAt } = await client();
    expect(answeredAt(await api.overview('acc1'))).toBe(stored);
  });

  it('is what the banner about a failed refresh says', () => {
    const app = readFileSync(new URL('../web/src/App.svelte', import.meta.url), 'utf8');
    // Set in one place only, together with the data it belongs to.
    expect(app.match(/\bloadedAt = (?!\$state)/g)).toHaveLength(1);
    expect(app).toMatch(/data = overview;\s+loadedAt = answeredAt\(overview\);/);
    // Ages go by a clock that runs: a second failure with the same text would not draw them again.
    const ages = app.split('timeAgo(').slice(1).map((rest) => rest.slice(0, 60));
    expect(ages.length).toBeGreaterThan(5);
    expect(ages.filter((a) => !a.includes(', clock)'))).toEqual([]);
  });
});

describe('an answer from an offline copy', () => {
  it('is reported with its time, and a live one after it too', async () => {
    const stored = Date.parse('2026-11-09T10:00:00Z');
    const answers = [
      new Response('{}', { headers: { 'X-Ambersight-Offline': '1', 'X-Ambersight-Stored-At': String(stored) } }),
      new Response('{}'),
    ];
    vi.stubGlobal('fetch', async () => answers.shift());
    const { api, onAnswerFrom } = await client();
    const from: (string | null)[] = [];
    onAnswerFrom((at) => from.push(at));
    await api.overview('acc1');
    await api.overview('acc1');
    expect(from).toEqual(['2026-11-09T10:00:00.000Z', null]);
  });
});
