// Outbound fetch allowlist: the Cloudflare API, the GitHub API (update notice, and lockfiles for the
// optional Packages check), the host
// of the configured webhook, and the optional hosts below when their feature is switched on.
// Nothing else is ever contacted.
// SPDX-License-Identifier: AGPL-3.0-only

const FIXED = ['api.cloudflare.com', 'api.github.com'];

/** Hosts that only some features contact, and only when the user switched them on. */
export const OPTIONAL_HOSTS = {
  incidents: 'www.cloudflarestatus.com',
  turnstile: 'challenges.cloudflare.com',
  packages: 'registry.npmjs.org',
  osv: 'api.osv.dev',
} as const;

/** A remote that accepts a request and never answers must not hold a scan or a sign-in. Covers reading the body too. */
export const OUTBOUND_TIMEOUT_MS = 30_000;

/** Requests one scan has open at the same time. A Worker may have six; the others would wait inside it, with their timeout running. */
export const PARALLEL_READS = 5;

/** Runs `fn` over the items, at most `size` at a time, and gives the results in the order of the items. */
export async function inPool<T, R>(items: readonly T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

export function allowedFetch(url: string, init: RequestInit, webhookUrl?: string, extra: string[] = []): Promise<Response> {
  const host = new URL(url).hostname;
  const allowed = [...FIXED, ...(webhookUrl ? [new URL(webhookUrl).hostname] : []), ...extra];
  if (!allowed.includes(host) || !url.startsWith('https://')) {
    return Promise.reject(new Error(`Blocked outbound request to ${host}: not on the allowlist.`));
  }
  // A redirect could lead anywhere, past the allowlist above: callers see the 3xx answer instead.
  return fetch(url, { redirect: 'manual', ...init, signal: init.signal ?? AbortSignal.timeout(OUTBOUND_TIMEOUT_MS) });
}
