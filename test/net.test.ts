// Outbound requests end by themselves when the remote never answers.
// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CfClient } from '../src/worker/cf';
import { allowedFetch } from '../src/worker/net';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('outbound time limit', () => {
  const calls: [string, () => Promise<unknown>][] = [
    ['allowedFetch', () => allowedFetch('https://api.github.com/zen', {})],
    ['a Cloudflare API read', () => CfClient.accounts('t')],
    ['a GraphQL query', () => new CfClient('t', 'acc1').graphql('query { viewer }', {})],
  ];
  it.each(calls)('gives up on a remote that never answers: %s', async (_name, call) => {
    // The time limit runs out when the test says so, not after half a minute.
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
    vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      // Without a signal nothing would ever end this request: fail at once instead of hanging.
      if (!init?.signal) return reject(new Error('no time limit'));
      init.signal.addEventListener('abort', () => reject(new Error('timed out')));
    }));
    const outcome = call().then(() => 'answered', (e: Error) => e.message);
    limit.abort();
    expect(await outcome).toBe('timed out');
    expect(timeout).toHaveBeenCalledOnce();
  });
});
