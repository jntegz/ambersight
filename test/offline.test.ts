// What the page is told about deleting this browser's offline copies.
// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';

// Imported by URL: the module needs DOM types, which this project's tsconfig lacks.
const OFFLINE = new URL('../web/src/lib/offline.ts', import.meta.url).href;
const load = async () => (await import(/* @vite-ignore */ OFFLINE)) as { clearOfflineCopies(): Promise<boolean> };

const NAMES = ['ambersight-shell-v3', 'ambersight-api-v3', 'another-app'];

afterEach(() => vi.unstubAllGlobals());

describe('clearOfflineCopies', () => {
  it('answers true once the API copies are deleted, and keeps the shell', async () => {
    const remove = vi.fn(async () => true);
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('caches', { keys: async () => NAMES, delete: remove });
    const { clearOfflineCopies } = await load();
    expect(await clearOfflineCopies()).toBe(true);
    expect(remove.mock.calls).toEqual([['ambersight-api-v3']]);
  });

  it('answers false when the browser cannot delete them', async () => {
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('caches', { keys: async () => NAMES, delete: async () => { throw new Error('storage error'); } });
    const { clearOfflineCopies } = await load();
    expect(await clearOfflineCopies()).toBe(false);
  });

  it('answers false when the browser cannot list them', async () => {
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('caches', { keys: async () => { throw new Error('storage error'); }, delete: async () => true });
    const { clearOfflineCopies } = await load();
    expect(await clearOfflineCopies()).toBe(false);
  });

  it('answers true where there is no Cache API', async () => {
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('caches', undefined);
    const { clearOfflineCopies } = await load();
    expect(await clearOfflineCopies()).toBe(true);
  });
});
