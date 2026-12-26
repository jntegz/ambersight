// Hygiene checks: M2 deprecation radar, M3 exposure audit, M7 zombies and orphans.
// Pure functions over Worker metadata and the account inventory.
// SPDX-License-Identifier: AGPL-3.0-only

import { bucketId, bucketOf, jurisdictionLabel, resourceLabel } from '../shared/buckets';
import { matchPattern, type Config, type Thresholds } from '../shared/config';
import { SAFE_NAME } from '../shared/findings';
import { fmtBytes } from '../shared/limits';
import type { Finding } from '../shared/types';
import type { AccessApp, AccessTargets } from './cf';
import { finding, type WorkerMeta, type WorkerStats } from './checks';

export type StorageKind4 = 'kv' | 'd1' | 'r2' | 'queues';

/** One KV namespace, D1 database, R2 bucket or queue, with what Ambersight knows about its use. */
export interface StorageFact {
  kind: StorageKind4;
  id: string;
  name: string | null;
  /** Used without a binding (a queue with a consumer or producer, or a dead-letter queue). */
  inUse?: boolean;

  /** Every Worker that binds it, in scope or not. Undefined when not worked out (older callers). */
  boundBy?: string[];
  /** Last hour with any operation (from the hourly operations, not reread each scan). */
  lastActiveHour?: string | null;
  bytes?: number | null;
  /** Keys (KV) or objects (R2), when Cloudflare reports them. */
  objects?: number | null;
}

export interface InventoryFacts {
  /** False until every in-scope Worker's settings (bindings) have been fetched once. */
  bindingsComplete: boolean;
  /** False until the first full inventory refresh has run. */
  refreshed: boolean;
  storage: StorageFact[];
  /**
   * Per kind, since when its operations are known without a gap (ISO time). Missing kind: no activity
   * claims. R2 buckets in a jurisdiction have a date of their own: versions up to 1.1.6 did not list
   * them, and dropped what was known of their use every day.
   */
  activitySince?: Partial<Record<StorageKind4 | 'r2-jurisdiction', string>>;
  routes: { id: string; pattern: string; script: string | null }[];
  domains: {
    id: string; hostname: string; script: string | null;
    /** Previews answer on <name>.<hostname>. */
    previews?: boolean;
    /** The hostname itself is switched off, and serves previews only. */
    off?: boolean;
  }[];
  /** Every Worker in the account, in scope or not. Undefined when not worked out (older callers). */
  workerNames?: Set<string>;
  /** Access applications in the account. Empty when the last list is days old; null when none was ever read. */
  access: Partial<AccessApp>[] | null;
  workersSubdomain: string | null;
  /** Days since Ambersight first stored metrics for this account. */
  trackingDays: number;
  retentionDays: number;
}

const DOCS = {
  modules: 'https://developers.cloudflare.com/workers/reference/migrate-to-module-workers/',
  compat: 'https://developers.cloudflare.com/workers/configuration/compatibility-dates/',
  flags: 'https://developers.cloudflare.com/workers/configuration/compatibility-flags/',
  sites: 'https://developers.cloudflare.com/workers/static-assets/migration-guides/migrate-from-workers-sites/',
  pricing: 'https://developers.cloudflare.com/workers/platform/pricing/',
  previews: 'https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/',
  domainPreviews: 'https://developers.cloudflare.com/workers/previews/custom-domains/',
  workersDev: 'https://developers.cloudflare.com/workers/configuration/routing/workers-dev/',
  access: 'https://developers.cloudflare.com/cloudflare-one/applications/configure-apps/self-hosted-public-app/',
  bindings: 'https://developers.cloudflare.com/workers/runtime-apis/bindings/',
};

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Operations this recent on an unbound resource mean something may still use it. */
const RECENT_HOURS = 48;

const BINDING_TYPE: Record<StorageKind4, string> = { kv: 'kv_namespace', d1: 'd1', r2: 'r2_bucket', queues: 'queue' };
export const STORAGE_LABEL: Record<StorageKind4, string> = { kv: 'KV namespace', d1: 'D1 database', r2: 'R2 bucket', queues: 'Queue' };

/**
 * What a binding points at, as looked up by `resourceTargets`. An R2 binding stored before
 * jurisdictions were kept can mean any bucket of its name, so none of them is called unused until
 * the Worker is read again.
 */
export function bindingTarget(b: { type: string; target?: string; jurisdiction?: string }): string | undefined {
  if (b.type !== 'r2_bucket' || !b.target) return b.target;
  return b.jurisdiction ? bucketId(b.target, b.jurisdiction) : `*_${b.target}`;
}
/** Under which targets a resource can be bound: queues by name, the rest by ID. */
export const resourceTargets = (r: { kind: string; id: string; name: string | null }): string[] =>
  r.kind === 'queues' ? [r.name ?? r.id] : r.kind === 'r2' ? [r.id, `*_${bucketOf(r.id).name}`] : [r.id];

/** The Workers that bind each resource, keyed "kind|id". */
export function boundByMap(
  workers: { name: string; bindings: { type: string; target?: string; jurisdiction?: string }[] | null }[],
  storage: Pick<StorageFact, 'kind' | 'id' | 'name'>[],
): Map<string, string[]> {
  const byTarget = new Map<string, Set<string>>();
  for (const w of workers) {
    for (const b of w.bindings ?? []) {
      const target = bindingTarget(b);
      if (!target) continue;
      const k = `${b.type}|${target}`;
      (byTarget.get(k) ?? byTarget.set(k, new Set()).get(k)!).add(w.name);
    }
  }
  const out = new Map<string, string[]>();
  for (const s of storage) {
    out.set(`${s.kind}|${s.id}`, [...new Set(resourceTargets(s).flatMap((t) => [...(byTarget.get(`${BINDING_TYPE[s.kind]}|${t}`) ?? [])]))].sort());
  }
  return out;
}

/**
 * How recently a resource had operations. recent: within 48 hours. earlier: inside the window.
 * quiet: none in the whole window (only claimed once this kind's operations have been read without
 * a gap for that long). unknown: not collected, or not for long enough.
 */
export type Activity = 'recent' | 'earlier' | 'quiet' | 'unknown';

export function activityOf(s: StorageFact, inv: Pick<InventoryFacts, 'activitySince'>, now: Date, windowDays: number): Activity {
  const since = inv.activitySince?.[s.kind === 'r2' && bucketOf(s.id).jurisdiction ? 'r2-jurisdiction' : s.kind];
  if (!since) return 'unknown';
  const age = s.lastActiveHour ? now.getTime() - Date.parse(s.lastActiveHour) : Infinity;
  if (age < RECENT_HOURS * HOUR_MS) return 'recent';
  if (age < windowDays * DAY_MS) return 'earlier';
  return now.getTime() - Date.parse(since) >= windowDays * DAY_MS ? 'quiet' : 'unknown';
}

/** The days without operations after which storage counts as unused: no longer than what is kept. */
const storageWindow = (inv: Pick<InventoryFacts, 'retentionDays'>, tf: (n: string) => Thresholds) => Math.min(tf('*').zombieDays, inv.retentionDays);

/** in-use, idle (bound, no operations), unbound, outside (unbound but still has operations). */
export type StorageStatus4 = 'in-use' | 'idle' | 'unbound' | 'outside';

export function storageStatus(s: StorageFact, activity: Activity): StorageStatus4 {
  const bound = (s.boundBy?.length ?? 0) > 0;
  if (!bound && !s.inUse) return activity === 'recent' ? 'outside' : 'unbound';
  return bound && activity === 'quiet' ? 'idle' : 'in-use';
}

/** Size, key or object count, and "empty", for a finding's evidence and message. */
function sizeFacts(s: StorageFact): { evidence: Record<string, string | number>; empty: boolean } {
  const evidence: Record<string, string | number> = {};
  if (s.bytes != null) evidence.size = fmtBytes(s.bytes);
  if (s.objects != null && (s.kind === 'kv' || s.kind === 'r2')) evidence[s.kind === 'kv' ? 'keys' : 'objects'] = s.objects;
  return { evidence, empty: (s.kind === 'kv' || s.kind === 'r2') && s.objects === 0 };
}

const day = (hour: string) => hour.slice(0, 10);

/**
 * Flags that do nothing once the compatibility date is on or after `since`, because the
 * behaviour became the default. Extend this list as Cloudflare graduates flags.
 * From 2026-08-04 Node.js compatibility is on by default (workers changelog 2026-08-04-nodejs-compat-default).
 */
export const REDUNDANT_FLAGS: { flag: string; since: string; note: string; /** Not the default for Python Workers. */ notPython?: true }[] = [
  { flag: 'nodejs_compat_v2', since: '2024-09-23', note: 'nodejs_compat includes v2 behaviour from 2024-09-23' },
  { flag: 'nodejs_compat', since: '2026-08-04', note: 'Node.js compatibility is the default from 2026-08-04' },
  { flag: 'enable_request_signal', since: '2026-11-17', note: 'request.signal is on by default from 2026-11-17' },
  { flag: 'new_module_registry', since: '2026-11-17', note: 'the new module registry is the default from 2026-11-17, except for Python Workers', notPython: true },
  { flag: 'temporal', since: '2026-12-01', note: 'the Temporal API is on by default from 2026-12-01' },
];

export function deprecationFindings(now: Date, meta: WorkerMeta[], tf: (n: string) => Thresholds): Finding[] {
  const out: Finding[] = [];
  for (const w of meta) {
    if (w.hasModules === false) {
      out.push(finding(
        'deprecation', w.name, 'service-worker-syntax', 'warning',
        'This Worker still uses the Service Worker syntax.',
        { format: 'service-worker' },
        'Migrate to ES modules: new features such as Durable Objects, Workflows and most bindings need it.',
        DOCS.modules,
      ));
    }
    if (w.compatibilityDate) {
      const months = monthsBetween(new Date(`${w.compatibilityDate}T00:00:00Z`), now);
      const limit = tf(w.name).compatAgeMonths;
      if (months >= limit) {
        out.push(finding(
          'deprecation', w.name, 'old-compat-date', 'warning',
          `The compatibility date ${w.compatibilityDate} is ${months} months old.`,
          { compatibilityDate: w.compatibilityDate, ageMonths: months, limitMonths: limit },
          'Read the compatibility flags changelog since that date, update compatibility_date and test.',
          DOCS.compat,
        ));
      }
    }
    if (w.usageModel && ['bundled', 'unbound'].includes(w.usageModel)) {
      out.push(finding(
        'deprecation', w.name, 'legacy-usage-model', 'warning',
        `This Worker reports the legacy "${w.usageModel}" usage model.`,
        { usageModel: w.usageModel },
        'Bundled and Unbound were replaced by Standard pricing. Remove usage_model from your Wrangler config and redeploy.',
        DOCS.pricing,
      ));
    }
    if (w.bindings?.some((b) => b.name === '__STATIC_CONTENT')) {
      out.push(finding(
        'deprecation', w.name, 'workers-sites', 'warning',
        'This Worker serves files with Workers Sites, which is deprecated.',
        { binding: '__STATIC_CONTENT' },
        'Move to Workers Static Assets: replace the [site] block with an assets directory.',
        DOCS.sites,
      ));
    }
    if (w.compatibilityDate) {
      const python = w.compatibilityFlags.includes('python_workers');
      const redundant = REDUNDANT_FLAGS.filter((r) => w.compatibilityFlags.includes(r.flag) && w.compatibilityDate! >= r.since && !(python && r.notPython));
      if (redundant.length) {
        out.push(finding(
          'deprecation', w.name, 'redundant-flags', 'info',
          `${redundant.length === 1 ? 'A compatibility flag is' : 'Compatibility flags are'} redundant at this compatibility date: ${redundant.map((r) => r.flag).join(', ')}.`,
          { flags: redundant.map((r) => r.flag).join(', '), compatibilityDate: w.compatibilityDate },
          'Remove the flag from compatibility_flags; the behaviour is already the default.',
          DOCS.flags,
        ));
      }
    }
  }
  return out;
}

/** Host part of a route pattern or URL, keeping a leading wildcard: "*.example.com/*" → "*.example.com". */
export function hostOf(pattern: string): string {
  return pattern.replace(/^https?:\/\//, '').split('/')[0].toLowerCase();
}

/**
 * Does an application's hostname cover `host`? One `*` stands for part of one label or all of it, so
 * "*.example.com" covers neither "example.com" nor "a.b.example.com". `host` can have a `*` of its own,
 * at the start of a label, for "every such name": then all of them have to be covered.
 */
function hostCovers(app: string, host: string): boolean {
  const want = app.split('.');
  const have = host.split('.');
  return want.length === have.length && want.every((w, i) => {
    const label = have[i];
    if (!label.includes('*')) return matchPattern(w, label);
    return w === label || (w.startsWith('*') && !w.includes('*', 1) && label.startsWith('*') && label.slice(1).endsWith(w.slice(1)));
  });
}

/** The hostnames of applications for a whole host. One for a path covers only that path, so it does not count. */
const rootHosts = (domains: string[]) => domains
  .map((d) => d.replace(/^https?:\/\//, '').toLowerCase().split('/'))
  .filter(([, ...path]) => ['', '*'].includes(path.join('/')))
  .map(([app]) => app);

/**
 * How closely the best of these application hostnames fits `host`: -1 for none, more for a longer
 * pattern, most for the name itself.
 */
const closest = (domains: string[], host: string): number =>
  Math.max(-1, ...rootHosts(domains).filter((app) => hostCovers(app, host)).map((app) => (app === host ? Number.MAX_SAFE_INTEGER : app.replace(/\*/g, '').length)));

/** The hosts an entry point (route pattern, hostname) serves: "*host/*" is the apex and every subdomain. */
function hostsOf(entry: string): string[] {
  const host = hostOf(entry);
  return host.startsWith('*') && !host.startsWith('*.') ? [host.slice(1), `*.${host.slice(1)}`] : [host];
}

/** True if Access application domains cover every host an entry point serves. */
export const accessCovers = (appDomains: string[], entry: string): boolean => hostsOf(entry).every((h) => closest(appDomains, h) >= 0);

export interface AccessCoverage {
  /** Is this entry point (route pattern, hostname) of this Worker behind Access? */
  entry: (worker: string, entry: string) => boolean;
  worker: (worker: string) => boolean;
  previews: (worker: string) => boolean;
  /** Are this Worker's previews on <name>.<hostname> behind Access? */
  domainPreviews: (worker: string, hostname: string) => boolean;
}

/**
 * What the Access applications cover together. The most specific one decides: an application for a
 * hostname (the closest match first), then one for this Worker, then one for all Workers. Covering a
 * Worker covers its previews, unless an application for the previews says otherwise. Between two that
 * say opposite things about the same target, the open one counts, so that doubt raises a finding.
 */
export function accessCoverage(
  apps: Partial<AccessApp>[] | null, subdomain: string | null = null,
  /** The Worker that answers on a hostname, if another one than the one asked about may. */
  ownerOf: (host: string) => string | undefined = () => undefined,
): AccessCoverage {
  const gates: Partial<AccessTargets>[] = apps ?? [];
  const opens = gates.map((a) => (a as Partial<AccessApp>).open ?? {}) as Partial<AccessTargets>[];
  const gated = gates.flatMap((a) => a.domains ?? []);
  const exempt = opens.flatMap((a) => a.domains ?? []);
  const exemptHosts = rootHosts(exempt);
  /** true or false when some application names the target, undefined when none does. */
  const says = (test: (a: Partial<AccessTargets>) => boolean | undefined) => (opens.some(test) ? false : gates.some(test) ? true : undefined);
  const host = (w: string, h: string) => {
    // "Every such name" is not covered when one of them is open, unless another Worker answers there.
    if (h.includes('*') && exemptHosts.some((e) => e !== h && hostCovers(h, e) && (ownerOf(e) ?? w) === w && closest(gated, e) <= closest(exempt, e))) return false;
    const [gate, open] = [closest(gated, h), closest(exempt, h)];
    return gate < 0 && open < 0 ? undefined : gate > open;
  };
  const own = (w: string) => says((a) => a.workers?.includes(w));
  const all = () => says((a) => a.allWorkers);
  const worker = (w: string) => own(w) ?? all() ?? false;
  /** By an application for the previews' hostnames, then for this Worker's previews, and so on up to all Workers. */
  const previewsOn = (w: string, hosts: string | null) => (hosts ? host(w, hosts.toLowerCase()) : undefined)
    ?? says((a) => a.previewWorkers?.includes(w)) ?? own(w) ?? says((a) => a.allPreviews) ?? all() ?? false;
  return {
    worker,
    // Previews answer on <version or alias>-<worker>.<subdomain>.workers.dev.
    previews: (w) => previewsOn(w, subdomain && `*-${w}.${subdomain}.workers.dev`),
    domainPreviews: (w, hostname) => previewsOn(w, `*.${hostname}`),
    entry: (w, e) => hostsOf(e).every((h) => host(w, h) ?? worker(w)),
  };
}

/** Public entry points per Worker: routes, custom domains and workers.dev. */
export function entryPoints(meta: WorkerMeta[], inv: InventoryFacts): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const add = (script: string | null, host: string) => {
    if (!script) return;
    const list = out.get(script) ?? [];
    if (!list.includes(host)) list.push(host);
    out.set(script, list);
  };
  for (const r of inv.routes) add(r.script, r.pattern);
  for (const d of inv.domains) if (!d.off) add(d.script, d.hostname);
  for (const m of meta) if (m.workersDev && inv.workersSubdomain) add(m.name, `${m.name}.${inv.workersSubdomain}.workers.dev`);
  return out;
}

export function exposureFindings(meta: WorkerMeta[], inv: InventoryFacts, accessCheck: boolean): Finding[] {
  const out: Finding[] = [];
  const entries = entryPoints(meta, inv);
  // On workers.dev, "staging-admin" can be a preview of admin or a Worker of that name.
  const owners = new Map([...entries].flatMap(([name, list]) => list.filter((e) => !hostOf(e).includes('*')).map((e) => [hostOf(e), name] as const)));
  if (inv.workersSubdomain) for (const name of inv.workerNames ?? meta.map((m) => m.name)) owners.set(`${name}.${inv.workersSubdomain}.workers.dev`.toLowerCase(), name);
  const ownPreviews = [...(inv.workerNames ?? [])];
  const access = accessCoverage(inv.access, inv.workersSubdomain, (host) => owners.get(host)
    // "*-staging-admin" is the previews of the Worker with the longest name that fits.
    ?? (host.endsWith(`.${inv.workersSubdomain}.workers.dev`) ? ownPreviews.filter((n) => host.split('.')[0].endsWith(`-${n.toLowerCase()}`)).sort((a, b) => b.length - a.length)[0] : undefined));
  for (const w of meta) {
    if (!w.listed) continue;
    const previewsPublic = w.previewsEnabled && !access.previews(w.name);
    const zoneEntries = [...inv.routes.filter((r) => r.script === w.name).map((r) => r.pattern), ...inv.domains.filter((d) => d.script === w.name && !d.off).map((d) => d.hostname)];
    const openPreviews = inv.domains.filter((d) => d.script === w.name && d.previews && !access.domainPreviews(w.name, d.hostname)).map((d) => `*.${d.hostname}`);
    if (openPreviews.length) {
      out.push(finding(
        'exposure', w.name, 'domain-previews', 'warning',
        `Previews of this Worker are public on ${openPreviews[0]}${openPreviews.length > 1 ? ` and ${openPreviews.length - 1} more` : ''}.`,
        { domain: openPreviews.slice(0, 3).join(', ') },
        'Unlike previews on workers.dev, these are not marked noindex, so search engines can list them. Protect them with Cloudflare Access, or set previews_enabled = false on the custom domain.',
        DOCS.domainPreviews,
      ));
    }
    if (previewsPublic && w.workersDev === false) {
      out.push(finding(
        'exposure', w.name, 'previews-without-workers-dev', 'critical',
        'Preview URLs are public although workers.dev is switched off.',
        { previews: 'on', workersDev: 'off' },
        'Turn off preview URLs (preview_urls = false) or protect them with Cloudflare Access. Disabling workers.dev does not disable previews.',
        DOCS.previews,
      ));
    } else if (previewsPublic) {
      out.push(finding(
        'exposure', w.name, 'preview-urls', 'warning',
        'Every version of this Worker gets a public preview URL.',
        { previews: 'on' },
        'Set preview_urls = false unless you share previews on purpose.',
        DOCS.previews,
      ));
    }
    if (w.workersDev && w.handlers.includes('fetch')) {
      const host = inv.workersSubdomain ? `${w.name}.${inv.workersSubdomain}.workers.dev` : 'workers.dev';
      const behindAccess = inv.workersSubdomain ? access.entry(w.name, host) : access.worker(w.name);
      if (zoneEntries.length) {
        out.push(finding(
          'exposure', w.name, 'workers-dev-duplicate', 'warning',
          `This Worker also answers on ${host}, next to ${zoneEntries[0]}.`,
          { workersDev: host, alsoOn: zoneEntries.slice(0, 3).join(', ') },
          behindAccess
            ? 'Access covers this address too, but requests on workers.dev skip your zone settings such as WAF rules. Set workers_dev = false if you do not use it.'
            : 'Requests on workers.dev skip your zone settings such as WAF and Access. Set workers_dev = false if you do not use it.',
          DOCS.workersDev,
        ));
      } else if (!behindAccess) {
        out.push(finding(
          'exposure', w.name, 'workers-dev-public', 'info',
          `This Worker is public on ${host}.`,
          { workersDev: host },
          'Fine if intended. Set workers_dev = false for internal Workers.',
          DOCS.workersDev,
        ));
      }
    }
    if (accessCheck && inv.access) {
      const open = (entries.get(w.name) ?? []).filter((e) => !access.entry(w.name, e));
      if (open.length) {
        out.push(finding(
          'exposure', w.name, 'not-behind-access', 'warning',
          `${open.length === 1 ? 'One public URL is' : `${open.length} public URLs are`} not covered by a Cloudflare Access application.`,
          { uncovered: open.slice(0, 3).join(', ') },
          'Ignore for public sites. For an internal tool, open the Worker\'s Access tab and choose Protect this Worker behind Access.',
          DOCS.access,
        ));
      }
    }
  }
  return out;
}

const QUIET_HANDLERS = new Set(['fetch']);

/**
 * The storage only this Worker binds, for "deleting it leaves behind ...". Two evidence keys:
 * leavesBehind for people, and _cleanup ("kind:id-or-name" separated by spaces; a bucket in a
 * jurisdiction by its ID, which holds it) for the delete commands. Storage that still had operations in the last 48 hours stays out of the commands.
 */
function leavesBehind(only: StorageFact[] | undefined, activity: (s: StorageFact) => Activity): Record<string, string> {
  if (!only?.length) return {};
  const ev: Record<string, string> = { leavesBehind: only.map((s) => `${STORAGE_LABEL[s.kind]} ${resourceLabel(s)}`).join(', ') };
  const busy = only.filter((s) => activity(s) === 'recent');
  if (busy.length) ev.stillUsed = busy.map(resourceLabel).join(', ');
  const keep = only.filter((s) => !busy.includes(s));
  // Names come from the Cloudflare API: one that is not a plain name becomes "?", which gets no command.
  const ref = (s: StorageFact) => (s.kind === 'kv' || (s.kind === 'r2' && bucketOf(s.id).jurisdiction) ? s.id : (s.name ?? s.id));
  if (keep.length) ev._cleanup = keep.map((s) => `${s.kind}:${SAFE_NAME.test(ref(s)) ? ref(s) : '?'}`).join(' ');
  return ev;
}

/**
 * The codes of unused-storage findings that may still hold while the bindings of some Worker are not
 * known. Left out is what the known part already answers: storage a Worker is known to bind is not
 * unbound, and storage used in the last two days may be used by the very Worker that was not read.
 */
export function unjudgedStorage(now: Date, inv: InventoryFacts, tf: (n: string) => Thresholds): string[] {
  const window = storageWindow(inv, tf);
  return inv.storage.flatMap((s) => {
    if (s.inUse) return [];
    const act = activityOf(s, inv, now, window);
    if (!s.boundBy?.length) return act === 'recent' ? [] : [`unbound-${s.kind}-${s.id}`];
    return act === 'quiet' ? [`bound-idle-${s.kind}-${s.id}`] : [];
  });
}

export function zombieFindings(now: Date, meta: WorkerMeta[], stats: WorkerStats[], inv: InventoryFacts, tf: (n: string) => Thresholds): Finding[] {
  const out: Finding[] = [];
  const byName = new Map(stats.map((s) => [s.name, s]));
  // What exists, not what is watched: a Worker left out of scope is still there to point at.
  const names = inv.workerNames ?? new Set(meta.map((m) => m.name));
  // Storage facts are only trusted once every Worker's bindings and the inventory are in.
  const storageKnown = inv.refreshed && inv.bindingsComplete;
  // Callers that do not work out boundBy (from every Worker) fall back to the in-scope Workers.
  const fallback = inv.storage.some((s) => !s.boundBy) ? boundByMap(meta, inv.storage) : null;
  const storage = storageKnown ? inv.storage.map((s) => (s.boundBy ? s : { ...s, boundBy: fallback!.get(`${s.kind}|${s.id}`) ?? [] })) : [];
  const resWindow = storageWindow(inv, tf);
  const activity = (s: StorageFact) => activityOf(s, inv, now, resWindow);
  const unused = new Set<string>();
  // A binding stored before jurisdictions were kept fits every bucket of its name. That is enough to
  // call none of them unused, and not enough to offer one for deletion with the Worker.
  const buckets = new Map(meta.map((w) => [w.name, new Set((w.bindings ?? []).filter((b) => b.type === BINDING_TYPE.r2).map(bindingTarget))]));
  // Storage bound by exactly one Worker, per Worker, worked out once.
  const onlyOf = new Map<string, StorageFact[]>();
  for (const s of storage) {
    if (s.inUse || s.boundBy?.length !== 1) continue;
    const [owner] = s.boundBy;
    if (s.kind === 'r2' && !buckets.get(owner)?.has(s.id)) continue;
    onlyOf.set(owner, [...(onlyOf.get(owner) ?? []), s]);
  }

  for (const w of meta) {
    const window = Math.min(tf(w.name).zombieDays, inv.retentionDays);
    const s = byName.get(w.name);
    const onlyFetch = w.handlers.length > 0 && w.handlers.every((h) => QUIET_HANDLERS.has(h));
    if (onlyFetch && inv.trackingDays >= window && (s?.requestsWindow ?? 0) === 0) {
      unused.add(w.name);
      out.push(finding(
        'zombies', w.name, 'no-traffic', 'info',
        `No requests in the last ${window} days.`,
        { days: window, ...leavesBehind(onlyOf.get(w.name), activity) },
        'If nobody uses it, delete the Worker and any storage only it uses.',
        DOCS.bindings,
      ));
    }
    if (w.listed && !w.deployedOn) {
      unused.add(w.name);
      out.push(finding(
        'zombies', w.name, 'never-deployed', 'info',
        'This Worker was created but never deployed.',
        { deployed: 'never', ...leavesBehind(onlyOf.get(w.name), activity) },
        'Deploy it or delete it.',
        DOCS.bindings,
      ));
    }
    for (const b of w.bindings ?? []) {
      if (b.type === 'service' && b.target && !names.has(b.target)) {
        out.push(finding(
          'zombies', w.name, `missing-service-${b.target}`, 'info',
          `Service binding ${b.name} points at ${b.target}, which no longer exists.`,
          { binding: b.name, target: b.target },
          'Remove the binding or deploy the missing Worker; calls through it fail.',
          DOCS.bindings,
        ));
      }
      if (b.type === 'tail_consumer' && b.target && !names.has(b.target)) {
        out.push(finding(
          'zombies', w.name, `missing-tail-${b.target}`, 'info',
          `Tail consumer ${b.target} no longer exists.`,
          { tailConsumer: b.target },
          'Remove it from tail_consumers.',
          DOCS.bindings,
        ));
      }
    }
  }

  if (inv.refreshed) {
    for (const r of inv.routes) {
      if (r.script && !names.has(r.script)) {
        out.push(finding(
          'zombies', '*', `orphan-route-${r.id}`, 'info',
          `Route ${r.pattern} points at ${r.script}, which no longer exists.`,
          { route: r.pattern, worker: r.script },
          'Delete the route in the zone\'s Workers Routes.',
          DOCS.bindings,
        ));
      }
    }
    for (const d of inv.domains) {
      if (d.script && !names.has(d.script)) {
        out.push(finding(
          'zombies', '*', `orphan-domain-${d.id}`, 'info',
          `Custom domain ${d.hostname} points at ${d.script}, which no longer exists.`,
          { domain: d.hostname, worker: d.script },
          'Remove the custom domain.',
          DOCS.bindings,
        ));
      }
    }
  }

  for (const s of storage) {
    if (s.inUse) continue;
    const name = s.name ?? s.id;
    const label = `${STORAGE_LABEL[s.kind]} ${resourceLabel(s)}`;
    const within = s.kind === 'r2' ? bucketOf(s.id).jurisdiction : null;
    const jurisdiction = within && jurisdictionLabel(within);
    const act = activity(s);
    const { evidence: size, empty } = sizeFacts(s);
    const isEmpty = empty ? ' It is empty.' : '';
    const owners = s.boundBy ?? [];
    if (!owners.length) {
      const base = `${label} is not bound to any Worker.`;
      if (act === 'recent') {
        out.push(finding(
          'zombies', '*', `unbound-${s.kind}-${s.id}`, 'info',
          `${label} is not bound to any Worker, but it had operations on ${day(s.lastActiveHour!)}.`,
          { [s.kind]: name, ...(jurisdiction ? { jurisdiction } : {}), lastUsed: day(s.lastActiveHour!), stillUsed: 'yes', ...size },
          'Something outside Workers may use it (the API, an S3 client, a public URL), or a Worker that used it was removed in the last two days. Do not delete it yet: if no new operations show up for a few days, it is safe to remove.',
          DOCS.bindings,
        ));
        continue;
      }
      const seen = act === 'quiet' ? ` No operations in the last ${resWindow} days.` : act === 'earlier' ? ` Last operations on ${day(s.lastActiveHour!)}, none since.` : '';
      out.push(finding(
        'zombies', '*', `unbound-${s.kind}-${s.id}`, 'info',
        `${base}${seen}${isEmpty}`,
        { [s.kind]: name, ...(jurisdiction ? { jurisdiction } : {}), ...(act === 'quiet' ? { lastUsed: `none in ${resWindow} days` } : act === 'earlier' ? { lastUsed: day(s.lastActiveHour!) } : {}), ...size },
        act === 'unknown'
          ? 'It may still be used from outside Workers (API, S3 client). If not, export what you need and delete it.'
          : 'Nothing outside Workers used it recently either. Export what you need and delete it.',
        DOCS.bindings,
      ));
      continue;
    }
    // Bound but idle. A resource bound only to one unused Worker is listed on that Worker's finding instead.
    if (act !== 'quiet' || (owners.length === 1 && unused.has(owners[0]))) continue;
    const shown = owners.length > 5 ? `${owners.slice(0, 5).join(', ')} and ${owners.length - 5} more` : owners.join(', ');
    const allUnused = owners.every((o) => unused.has(o));
    out.push(finding(
      'zombies', '*', `bound-idle-${s.kind}-${s.id}`, 'info',
      `${label} had no operations in the last ${resWindow} days, though ${owners.length === 1 ? `${shown} binds it` : `${shown} bind it`}.${allUnused ? ` ${owners.length === 1 ? 'That Worker is' : 'Those Workers are'} unused too.` : ''}${isEmpty}`,
      { [s.kind]: name, ...(jurisdiction ? { jurisdiction } : {}), boundTo: shown, lastUsed: `none in ${resWindow} days`, ...size },
      'If nothing needs it, remove the binding from each Worker\'s Wrangler config and redeploy, then delete it. Yearly jobs and backups can look idle.',
      DOCS.bindings,
    ));
  }
  return out;
}

export function hygieneFindings(
  now: Date, meta: WorkerMeta[], stats: WorkerStats[], inv: InventoryFacts, config: Config, tf: (n: string) => Thresholds,
): Finding[] {
  const out: Finding[] = [];
  if (config.modules.deprecation) out.push(...deprecationFindings(now, meta, tf));
  if (config.modules.exposure) out.push(...exposureFindings(meta, inv, config.modules.access));
  if (config.modules.zombies) out.push(...zombieFindings(now, meta, stats, inv, tf));
  return out;
}

export function monthsBetween(a: Date, b: Date): number {
  return (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth()) - (b.getUTCDate() < a.getUTCDate() ? 1 : 0);
}
