// What a request may cost before anybody has proved who they are, answers shared between requests,
// and which token permissions count as read-only.
// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="node" />
import { timingSafeEqual } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../src/shared/config';
import { EXPECTED_TOKEN_PERMISSIONS } from '../src/shared/token';
import { login } from '../src/worker/auth';
import { MAX_BODY, MAX_LARGE_BODY } from '../src/worker/body';
import { upsertAccount } from '../src/worker/db';
import type { Env } from '../src/worker/env';
import worker, { clearUpstreamAnswers, usageBuffer } from '../src/worker/index';
import { writeScopes } from '../src/worker/setup';
import { createD1 } from './d1';
import { NOW } from './fixtures';

const subtle = crypto.subtle as unknown as { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b));

const PASS = 'correct horse battery';
const ORIGIN = 'https://ambersight.example';
const background: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => void background.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;

afterEach(async () => {
  await Promise.allSettled(background.splice(0));
  vi.unstubAllGlobals();
  clearUpstreamAnswers();
  usageBuffer.reset();
});

async function ready(over: Partial<Env> = {}) {
  const env: Env = { DB: createD1(), ASSETS: {} as Fetcher, CF_API_TOKEN: 't', ADMIN_PASSPHRASE: PASS, ...over };
  await upsertAccount(env.DB, { id: 'acc1', name: 'One' }, NOW).run();
  const r = await login(env, PASS, '1.1.1.1');
  if (!r.ok) throw new Error(r.error);
  const headers = { Cookie: r.cookie.split(';')[0], Origin: ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.1.1.1' };
  return { env, send: (method: string, path: string, body?: BodyInit, more: Record<string, string> = {}) =>
    worker.fetch(new Request(`${ORIGIN}${path}`, { method, body, headers: { ...headers, ...more }, ...(body instanceof ReadableStream ? { duplex: 'half' } : {}) } as RequestInit), env, ctx) };
}

/** An endless body, in pieces of 16 KB, that counts how much of it was taken. */
function endless() {
  const read = { bytes: 0 };
  const piece = new TextEncoder().encode('a'.repeat(16 * 1024));
  const body = new ReadableStream({
    pull(ctl) {
      // Stops by itself after 4 MB, so that a reader without a limit ends too.
      if (read.bytes >= 4 * 1024 * 1024) return ctl.close();
      read.bytes += piece.byteLength;
      ctl.enqueue(piece);
    },
  });
  return { body, read };
}

describe('the size of a request', () => {
  it.each(['/api/login', '/api/login/passkey', '/api/login/link', '/api/login/link/confirm'])('is limited before sign-in: %s', async (path) => {
    const { send } = await ready();
    const { body, read } = endless();
    const res = await send('POST', path, body, { Cookie: '' });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'The request is too large.' });
    expect(read.bytes).toBeLessThan(MAX_BODY * 2);
  });

  it('allows settings and lists of findings more, but not without end', async () => {
    const { send } = await ready();
    const config = { ...defaultConfig(), ignored: 'x'.repeat(2 * MAX_BODY) };
    expect((await send('PUT', '/api/config', JSON.stringify(config))).status).toBe(200);
    const ids = Array.from({ length: 500 }, (_, i) => `acc1|${'w'.repeat(200)}${i}|errors|error-rate`);
    expect((await send('POST', '/api/findings/bulk', JSON.stringify({ ids, action: 'acknowledge' }))).status).toBe(200);
    expect((await send('PUT', '/api/config', JSON.stringify({ x: 'x'.repeat(MAX_LARGE_BODY) }))).status).toBe(413);
  });
});

describe('answers kept from Cloudflare and GitHub', () => {
  it('never makes a request wait for one that another request started', async () => {
    const { send } = await ready({ GITHUB_TOKEN: 'g' });
    let calls = 0;
    vi.stubGlobal('fetch', () => (++calls === 1 ? new Promise(() => {}) : Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } }))));
    void send('GET', '/api/github-repos');
    await vi.waitFor(() => expect(calls).toBe(1));
    const second = await Promise.race([send('GET', '/api/github-repos'), new Promise<null>((r) => setTimeout(() => r(null), 500))]);
    expect(second?.status).toBe(200);
  });
  it('keeps a finished one for the next request', async () => {
    const { send } = await ready({ GITHUB_TOKEN: 'g' });
    let calls = 0;
    vi.stubGlobal('fetch', async () => (calls++, new Response('[]', { headers: { 'Content-Type': 'application/json' } })));
    await send('GET', '/api/github-repos');
    const first = calls;
    await send('GET', '/api/github-repos');
    expect(calls).toBe(first);
  });
});

describe('a read-only token', () => {
  it('has only permissions that end in Read', () => {
    const changing = ['Workers Scripts Write', 'Cache Purge', 'Zero Trust: Seats', 'Workers Scripts Run', 'Access: Users Provisioning'];
    expect(writeScopes([...EXPECTED_TOKEN_PERMISSIONS, 'Workers Tail Read', ...changing])).toEqual(changing);
    expect(writeScopes([...EXPECTED_TOKEN_PERMISSIONS])).toEqual([]);
  });
});
