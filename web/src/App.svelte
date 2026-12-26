<!-- Ambersight shell: sign-in, first-run setup, header and navigation, then the Overview, Timeline or Settings page. -->
<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { Config } from '../../src/shared/config';
  import type { AccountSummary, Overview as OverviewData } from '../../src/shared/types';
  import Icon, { type IconName } from './components/Icon.svelte';
  import LinkSignIn from './components/LinkSignIn.svelte';
  import Login from './components/Login.svelte';
  import Logo from './components/Logo.svelte';
  import SinceLastVisit from './components/SinceLastVisit.svelte';
  import CommandPalette, { type Command } from './components/CommandPalette.svelte';
  import Accounts from './pages/Accounts.svelte';
  import Findings from './pages/Findings.svelte';
  import Overview from './pages/Overview.svelte';
  import Resources from './pages/Resources.svelte';
  import Timeline from './pages/Timeline.svelte';
  import { auth } from './lib/auth.svelte';
  import { answeredAt, api, ApiError, closeSession, num, onAccountRefused, onAnswerFrom, onSessionEnded, signInCount, timeAgo, UNKNOWN_ACCOUNT, workerHref } from './lib/api';
  import { forgetFleetData, SIGN_OUT_PENDING } from './lib/browserData';
  import { httpUrl } from './lib/links';
  import { lazyPage } from './lib/lazy.svelte';
  import { clearOfflineCopies } from './lib/offline';
  import { loadPrefs } from './lib/prefs';
  import { parseHash, rangeParam, safeDecode, type Route } from './lib/route';
  import { currentTheme, setTheme, type Theme } from './lib/theme';
  import { sortBy } from './lib/sortNames';

  // The larger pages, and the setup that is seen once: downloaded when they are opened.
  const analyticsPage = lazyPage(() => import('./pages/Analytics.svelte'));
  const packagesPage = lazyPage(() => import('./pages/Packages.svelte'));
  const settingsPage = lazyPage(() => import('./pages/Settings.svelte'));
  const setupPage = lazyPage(() => import('./pages/Setup.svelte'));
  const workerPage = lazyPage(() => import('./pages/Worker.svelte'));
  const LAZY: Partial<Record<Route, { load(): void }>> = { analytics: analyticsPage, packages: packagesPage, settings: settingsPage, worker: workerPage };

  type View = 'loading' | 'login' | 'link' | 'ready' | 'error';
  let view = $state<View>('loading');

  // ---- An e-mailed sign-in link: "#/link/<token>". The token leaves the address bar and history at
  // once; it lives only in this page until it is used or the page closes.
  function takeLinkToken(): string | null {
    const m = /^#\/link\/([a-f0-9]{64})$/.exec(location.hash);
    if (!m) return null;
    history.replaceState(history.state, '', `${location.pathname}${location.search}#/`);
    return m[1];
  }
  let linkToken = $state<string | null>(takeLinkToken());
  function linkDone(signed: boolean) {
    linkToken = null;
    if (signed) void signedIn();
    // Opened while already signed in: carry on with this session.
    else if (auth.method) void load();
    else view = 'login';
  }
  let data = $state<OverviewData | null>(null);
  let config = $state<Config | null>(null);
  /** Why the last refresh failed. With data on the page it is a notice, and the data stays. */
  let error = $state('');
  let loginMessage = $state('');
  let scanning = $state(false);
  let notice = $state<{ text: string; tone: 'ok' | 'warn' } | null>(null);
  let query = $state('');
  let theme = $state<Theme>(currentTheme());
  let searchEl = $state<HTMLInputElement>();

  // ---- Accounts: the selected one is remembered per browser.
  const ACCOUNT_KEY = 'ambersight-account';
  let selected = $state<string | null>((() => { try { return localStorage.getItem(ACCOUNT_KEY); } catch { return null; } })());
  let accounts = $state<AccountSummary[] | null>(null);
  let accountsError = $state('');
  const multi = $derived((data?.accountCount ?? 1) > 1);
  /** False while another account was picked and its overview has not arrived: `data` is still the last one's. */
  const showing = $derived(!selected || !data?.account || data.account.id === selected);
  function remember(id: string | null) {
    selected = id;
    try {
      if (id) localStorage.setItem(ACCOUNT_KEY, id);
      else localStorage.removeItem(ACCOUNT_KEY);
    } catch {}
  }
  // The remembered account is no longer watched: forget it and load the default one, once.
  let resettingAccount = false;
  onAccountRefused(() => {
    if (resettingAccount) return;
    resettingAccount = true;
    remember(null);
    load().finally(() => (resettingAccount = false));
  });
  async function loadAccounts() {
    const mine = session;
    try {
      const list = await api.accounts();
      if (mine !== session) return;
      accounts = list;
      accountsError = '';
    } catch (e) {
      if (mine === session) accountsError = (e as Error).message; // the last list stays
    }
  }
  async function selectAccount(id: string) {
    remember(id);
    query = '';
    error = '';
    const last = api.overview.seen(id);
    if (last) show(last);
    if (route === 'accounts') location.hash = '#/';
    await load();
  }

  // ---- Routing: "#/<page>?params" and "#/worker/<name>?range=30d" are pages; any other hash (like
  // "#attention-title") is an anchor on the overview. Old "#w-<name>" links open the Worker page.
  const initial = parseHash(location.hash.startsWith('#w-') ? `#/worker/${location.hash.slice(3)}` : location.hash);
  let route = $state<Route>(initial.route);
  let routeArg = $state<string | null>(initial.arg);
  let routeParams = $state<URLSearchParams>(initial.params);
  async function onHash() {
    if (location.hash.startsWith('#/link/')) {
      linkToken = takeLinkToken();
      if (linkToken) view = 'link';
      return;
    }
    if (location.hash.startsWith('#w-')) {
      location.replace(workerHref(safeDecode(location.hash.slice(3))));
      return;
    }
    const loc = parseHash(location.hash);
    const anchor = location.hash === '#attention-title';
    if (loc.route !== route || loc.arg !== routeArg || loc.params.toString() !== routeParams.toString()) {
      route = loc.route;
      routeArg = loc.arg;
      routeParams = loc.params;
      query = '';
      if (!anchor) scrollTo(0, 0);
    }
    if (anchor) {
      // The target may only exist once the overview has rendered.
      await tick();
      const el = document.getElementById(safeDecode(location.hash.slice(1)));
      el?.scrollIntoView({ block: 'start' });
      // Re-trigger :target highlighting after a page switch.
      if (el) { el.style.animation = 'none'; void el.offsetWidth; el.style.animation = ''; }
    }
  }
  // Together with the page's data, not after it.
  $effect.pre(() => LAZY[route]?.load());
  $effect(() => { if (data?.setupDone === false) setupPage.load(); });

  type NavItem = { route: Route; href: string; label: string; icon: IconName; group: 'monitor' | 'track' | 'config'; multiOnly?: boolean };
  const NAV_ALL: NavItem[] = [
    { route: 'accounts', href: '#/accounts', label: 'Accounts', icon: 'grid', group: 'monitor', multiOnly: true },
    { route: 'overview', href: '#/', label: 'Overview', icon: 'overview', group: 'monitor' },
    { route: 'analytics', href: '#/analytics', label: 'Analytics', icon: 'chart', group: 'monitor' },
    { route: 'timeline', href: '#/timeline', label: 'Timeline', icon: 'timeline', group: 'monitor' },
    { route: 'findings', href: '#/findings', label: 'Findings', icon: 'inbox', group: 'track' },
    { route: 'packages', href: '#/packages', label: 'Packages', icon: 'package', group: 'track' },
    { route: 'resources', href: '#/resources', label: 'Resources', icon: 'zombies', group: 'track' },
    { route: 'settings', href: '#/settings', label: 'Settings', icon: 'settings', group: 'config' },
  ];

  const NAV = $derived(NAV_ALL.filter((n) => !n.multiOnly || multi));
  const NAV_GROUPS = $derived([
    { id: 'monitor' as const, label: 'Monitor', items: NAV.filter((n) => n.group === 'monitor') },
    { id: 'track' as const, label: 'Track', items: NAV.filter((n) => n.group === 'track') },
    { id: 'config' as const, label: '', items: NAV.filter((n) => n.group === 'config') },
  ]);

  const navBadge = $derived.by((): Partial<Record<Route, { text: string; tone: 'crit' | 'warn' | 'muted'; title: string }>> => {
    const out: Partial<Record<Route, { text: string; tone: 'crit' | 'warn' | 'muted'; title: string }>> = {};
    const open = (showing && data?.findings) || [];
    const attention = open.filter((f) => f.severity === 'critical' || f.severity === 'warning');
    if (attention.length) {
      const hasCrit = attention.some((f) => f.severity === 'critical');
      out.findings = { text: String(attention.length), tone: hasCrit ? 'crit' : 'warn', title: `${attention.length} critical or warning findings` };
    }
    const pkgFindings = open.filter((f) => f.module === 'packages');
    if (config && !config.modules.packages) {
      out.packages = { text: 'off', tone: 'muted', title: 'Packages check is off — open to set up' };
    } else if (pkgFindings.length) {
      const scripts = new Set(pkgFindings.map((f) => f.script)).size;
      const hasCrit = pkgFindings.some((f) => f.severity === 'critical');
      const hasWarn = pkgFindings.some((f) => f.severity === 'warning');
      out.packages = {
        text: String(scripts),
        tone: hasCrit ? 'crit' : hasWarn ? 'warn' : 'muted',
        title: `${scripts} ${scripts === 1 ? 'Worker has' : 'Workers have'} package updates or security advisories`,
      };
    }
    return out;
  });

  function toggleTheme() {
    theme = theme === 'dark' ? 'light' : 'dark';
    setTheme(theme);
  }

  /** Refreshes the dashboard. After a sign-out nothing reopens it but signing in. */
  async function load() {
    if (view !== 'login') await readOverview();
  }

  /** Puts an overview on the page, with its own time: it can be one this tab got a while ago. */
  function show(overview: OverviewData) {
    data = overview;
    loadedAt = answeredAt(overview);
  }

  async function readOverview() {
    const mine = session;
    const asked = selected;
    triedAt = clock = Date.now();
    try {
      const overview = await api.overview(asked ?? undefined);
      // The session ended meanwhile, or another account was picked: that one's answer is on its way.
      if (mine !== session || asked !== selected) return;
      show(overview);
      error = '';
      if (overview.account && overview.account.id !== selected) remember(overview.account.id);
      view = 'ready';
      if (overview.accountCount > 1) loadAccounts();
      loginMessage = '';
      if (!config && overview.setupDone !== false) api.config().then((c) => { if (mine === session) config = c; }, () => {});
    } catch (e) {
      if (mine !== session || asked !== selected) return; // a sign-in page or another account stays as it is
      if (e instanceof ApiError && e.code === UNKNOWN_ACCOUNT) return; // the reload above takes over
      if (e instanceof ApiError && e.status === 401) signedOut();
      else {
        error = (e as Error).message;
        // One failed refresh does not take away what is on the page, nor settings that are not saved yet.
        if (!data) view = 'error';
      }
    }
  }

  // ---- A tab that was left open: when it is looked at again and a newer scan is due, it refreshes.
  /** When the server gave what is on the page. */
  let loadedAt = $state(0);
  /** When it was last asked, also when that failed: not again on every glance. */
  let triedAt = 0;
  /** The time the ages in the page frame are counted to. Without it they stay as first drawn while nothing else changes. */
  let clock = $state(Date.now());
  $effect(() => {
    const timer = setInterval(() => (clock = Date.now()), 60_000);
    return () => clearInterval(timer);
  });
  function onVisible() {
    if (document.visibilityState !== 'visible') return;
    const now = (clock = Date.now());
    if (view !== 'ready' || !data) return;
    const scanDue = !data.lastScanAt || now - Date.parse(data.lastScanAt) > interval * 60_000;
    if (scanDue && now - triedAt > 5 * 60_000) void load();
  }

  // ---- Answers from this browser's offline copies, also when the browser believes it is online.
  let copyFrom = $state<string | null>(null);
  onAnswerFrom((storedAt) => (copyFrom = storedAt));

  async function scanNow() {
    const mine = session;
    scanning = true;
    notice = null;
    try {
      const r = await api.scan(selected ?? undefined);
      if (mine !== session) return;
      const parts = r.skipped
        ? ['A scan is running or has just finished, so this one was skipped. Try again in a few minutes.']
        : [
            `Scanned ${num(r.workers)} Workers, ${num(r.findings)} open ${r.findings === 1 ? 'finding' : 'findings'}, ${num(r.subrequests)} API calls.`,
            ...(r.detailRemaining ? [`${num(r.detailRemaining)} Workers still need a detailed look; the next scans finish them.`] : []),
            ...r.warnings,
          ];
      notice = { text: parts.join(' '), tone: r.warnings.length ? 'warn' : 'ok' };
      await load();
    } catch (e) {
      if (mine !== session) return;
      if (e instanceof ApiError && e.status === 401) signedOut();
      else notice = { text: (e as Error).message, tone: 'warn' };
    } finally {
      if (mine === session) scanning = false;
    }
  }

  /**
   * A change to findings: refreshes the overview, or says in the banner that it did not go through.
   * True when it did, so that a page refreshes itself only then.
   */
  async function changed(request: Promise<unknown>): Promise<boolean> {
    const mine = session;
    try {
      await request;
    } catch (e) {
      if (mine !== session) return false;
      if (e instanceof ApiError && e.status === 401) signedOut();
      else notice = { text: `The finding was not changed: ${(e as Error).message}`, tone: 'warn' };
      return false;
    }
    void load();
    return true;
  }
  const acknowledge = (id: string) => changed(api.acknowledge(id));
  const snooze = (id: string, days: 7 | 30 | 90) => changed(api.snooze(id, days));
  const restore = (id: string) => changed(api.restore(id));
  const bulk = (ids: string[], action: 'acknowledge' | 'snooze', days?: 7 | 30 | 90) => changed(api.bulk(ids, action, days));

  /** Switch one check off. Its findings disappear now and resolve on the next scan. */
  async function mute(check: string) {
    const mine = session;
    try {
      // Asked again: the copy this page holds may be older than a change made in another tab.
      const current = await api.config();
      if (mine !== session) return;
      const saved = await api.saveConfig({ ...current, mutedChecks: [...new Set([...(current.mutedChecks ?? []), check])] }, 'keep', current);
      if (mine !== session) return;
      config = saved;
      notice = { text: 'Check turned off. Turn it back on in Settings › Checks.', tone: 'ok' };
    } catch (e) {
      if (mine !== session) return;
      notice = { text: (e as Error).message, tone: 'warn' };
    }
  }

  /** Settings may finish saving after the session ended. */
  function configSaved(saved: Config) {
    if (view === 'login') return;
    config = saved;
    load();
  }

  // ---- The end of a session, however it ends: nothing of the fleet stays in this browser.
  /** Counts session ends, so that an answer asked for before one is dropped when it arrives. */
  let session = 0;
  /** The browser refused to delete its offline copies of what was on the page. */
  let copiesLeft = $state(false);
  const COPIES_LEFT = "This browser did not let Ambersight delete its offline copies. Clear this site's data in the browser's settings.";
  function signedOut(message?: string) {
    session++;
    closeSession();
    const hadData = data !== null;
    void clearOfflineCopies().then((cleared) => { if (hadData && !cleared) copiesLeft = true; });
    // The check at the start failed, so how one can sign in here is not known yet.
    if (!sessionKnown) void api.session().then(applySession, () => {});
    try { forgetFleetData(localStorage); } catch {}
    selected = null;
    accounts = null;
    accountsError = '';
    copyFrom = null;
    error = '';
    data = null;
    config = null;
    notice = null;
    query = '';
    palette = false;
    scanning = false;
    // A late refusal reaching the sign-in page leaves what it says about the sign-out alone.
    if (message !== undefined || view !== 'login') loginMessage = message ?? '';
    view = 'login';
  }
  onSessionEnded(() => signedOut());

  // ---- Signing out. The cookie is HttpOnly, so only the server can end the session: until it has
  // confirmed, the sign-in page says so, and the attempt is repeated (also after a reload).
  const SIGN_OUT_UNCONFIRMED = "This browser's copy of your data is gone, but the server did not confirm the sign-out, so your session may still be active. Anyone using this browser could be signed in. Try again, or sign out every other session from another device in Settings › Security.";
  let signOutPending = $state((() => { try { return localStorage.getItem(SIGN_OUT_PENDING) === '1'; } catch { return false; } })());
  let signingOut = $state(false);
  function markSignOutPending(pending: boolean) {
    signOutPending = pending;
    try {
      if (pending) localStorage.setItem(SIGN_OUT_PENDING, '1');
      else localStorage.removeItem(SIGN_OUT_PENDING);
    } catch {}
  }
  async function finishSignOut() {
    if (signingOut) return;
    const mine = signInCount();
    signingOut = true;
    markSignOutPending(true);
    loginMessage = 'Signing out…';
    const confirmed = await api.logout().then(() => true, () => false);
    signingOut = false;
    if (mine !== signInCount()) return; // signed in again meanwhile
    markSignOutPending(!confirmed);
    loginMessage = confirmed ? 'You are signed out.' : SIGN_OUT_UNCONFIRMED;
  }
  async function signOut() {
    // Local data goes first: a slow or failed request must not keep it here.
    signedOut();
    await finishSignOut();
  }
  function signedIn() {
    session++;
    copiesLeft = false;
    markSignOutPending(false);
    void api.session().then(applySession, () => {});
    return readOverview();
  }
  /** Keeps what the pages need to know about signing in current. */
  let sessionKnown = false;
  function applySession(s: Awaited<ReturnType<typeof api.session>> | null) {
    if (s) sessionKnown = true;
    turnstileSiteKey = s?.turnstileSiteKey ?? null;
    signInWays = s?.signIn ?? { passkeys: false, link: false };
    auth.passkeys = signInWays.passkeys;
    auth.link = signInWays.link;
    auth.method = s?.method ?? null;
  }

  // ---- Update notice, dismissable per version.
  const DISMISS = 'ambersight-update-dismissed';
  let dismissed = $state((() => { try { return localStorage.getItem(DISMISS) ?? ''; } catch { return ''; } })());
  function dismissUpdate(version: string) {
    dismissed = version;
    try { localStorage.setItem(DISMISS, version); } catch {}
  }

  // ---- Command palette (Ctrl+K / Cmd+K) and "g then a letter" shortcuts.
  let palette = $state(false);
  const goKey = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? '⌘K' : 'Ctrl K';
  let pendingG = 0;
  const GO: Record<string, string> = { o: '#/', a: '#/analytics', f: '#/findings', t: '#/timeline', r: '#/resources', p: '#/packages', s: '#/settings' };
  const commands = $derived.by((): Command[] => [
    ...NAV.map((n) => ({ id: `page-${n.route}`, label: n.label, hint: 'Page', icon: n.icon, run: () => (location.hash = n.href) })),
    ...((showing && data?.workers) || []).map((w) => ({
      id: `w-${w.name}`, label: w.name, icon: 'worker' as const,
      hint: [w.topFinding?.severity, ...w.groups].filter(Boolean).join(' · ') || 'Worker',
      run: () => (location.hash = workerHref(w.name)),
    })),
    ...(multi ? (accounts ?? []).map((a) => ({ id: `a-${a.id}`, label: a.label, hint: 'Switch account', icon: 'grid' as const, run: () => selectAccount(a.id) })) : []),
    { id: 'scan', label: 'Scan now', hint: 'Action', icon: 'refresh', run: scanNow },
    { id: 'theme', label: theme === 'dark' ? 'Light theme' : 'Dark theme', hint: 'Action', icon: theme === 'dark' ? 'sun' : 'moon', run: toggleTheme },
  ]);

  function onKey(e: KeyboardEvent) {
    const typing = e.target instanceof HTMLElement && e.target.closest('input, textarea, select, [contenteditable]');
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && view === 'ready') {
      e.preventDefault();
      palette = !palette;
      return;
    }
    if (!typing && !e.metaKey && !e.ctrlKey && !e.altKey && view === 'ready') {
      if (e.key === 'g') {
        pendingG = Date.now();
        return;
      }
      if (pendingG && Date.now() - pendingG < 1200 && GO[e.key]) {
        pendingG = 0;
        e.preventDefault();
        location.hash = GO[e.key];
        return;
      }
      pendingG = 0;
    }
    if (e.key === '/' && !typing && searchEl) {
      e.preventDefault();
      searchEl.focus();
    } else if (e.key === 'Escape' && e.target === searchEl) {
      query = '';
      searchEl?.blur();
    }
  }

  /**
   * Asks for what the first page shows while the session is still being checked, instead of one after
   * the other. A remembered account means someone was signed in here. Only a head start: the steps
   * below stay as they are and find the answers on the way, and without a session all get a 401.
   */
  function headStart() {
    if (!selected || linkToken || signOutPending || !navigator.onLine) return;
    const account = selected;
    api.overview.prime(account);
    api.config.prime();
    if (route === 'worker' && routeArg) api.worker.prime(routeArg, rangeParam(routeParams, '7d'), account);
    else if (route === 'analytics') api.analytics.prime(rangeParam(routeParams, '30d'), account);
    else if (route === 'settings') {
      api.setupLocal.prime();
      api.setup.prime();
    } else if (route === 'resources') api.resources.prime(account);
    else if (route === 'packages') api.packages.prime(account);
    else if (route === 'timeline') {
      const { days } = loadPrefs('ambersight-timeline', { days: 14 });
      api.timeline.prime([7, 14, 30].includes(days) ? days : 14, account);
    }
  }

  let offline = $state(typeof navigator !== 'undefined' && navigator.onLine === false);
  let turnstileSiteKey = $state<string | null>(null);
  let signInWays = $state({ passkeys: false, link: false });
  onMount(async () => {
    const checking = api.session();
    headStart();
    const s = await checking.catch(() => null);
    applySession(s);
    if (linkToken) {
      view = 'link';
      return;
    }
    // A sign-out the server never confirmed comes first: this browser does not reopen the session.
    if (signOutPending) {
      signedOut(SIGN_OUT_UNCONFIRMED);
      if (navigator.onLine) await finishSignOut();
      return;
    }
    // No answer about the session is not "signed out". The overview settles it: with the data, with a
    // recent copy when the server cannot be reached, with the sign-in page, or with what went wrong.
    if (!s) offline = !navigator.onLine;
    if (!s || s.authenticated) await load();
    else signedOut();
  });

  const searchable = $derived(route !== 'settings' && route !== 'worker');
  const searchLabel = $derived(
    ({ timeline: 'Search deploys', accounts: 'Search accounts', packages: 'Search packages', resources: 'Search resources', findings: 'Search findings' } as Partial<Record<Route, string>>)[route] ?? 'Search Workers',
  );
  // An account that has not been scanned for 3 of its intervals: the cron may be detached.
  // Without the scan queue, one cron tick (every 15 min) scans one account.
  const interval = $derived(data?.features?.queue ? (config?.scanIntervalMinutes ?? 60) : Math.max(config?.scanIntervalMinutes ?? 60, (data?.accountCount ?? 1) * 15));
  const stale = $derived(showing && !!data?.lastScanAt && Date.now() - new Date(data.lastScanAt).getTime() > 3 * interval * 60_000);
</script>

{#snippet arriving(failed: boolean)}
  {#if failed}
    <div class="card empty"><p role="alert">This page could not be loaded. Ambersight may have been updated since this tab was opened.</p><button type="button" onclick={() => location.reload()}>Reload</button></div>
  {:else}
    <div class="card empty muted" aria-busy="true"><p>Loading…</p></div>
  {/if}
{/snippet}

<svelte:document onvisibilitychange={onVisible} />
<svelte:window onkeydown={onKey} onhashchange={onHash} ononline={() => { offline = false; if (signOutPending) finishSignOut(); else if (view === 'ready') load(); }} onoffline={() => (offline = true)} />

{#if view === 'login'}
  <Login onSignedIn={signedIn} message={[loginMessage, copiesLeft ? COPIES_LEFT : ''].filter(Boolean).join(' ')} {turnstileSiteKey} signIn={signInWays} onRetrySignOut={signOutPending ? finishSignOut : null} retrying={signingOut} />
{:else if view === 'link' && linkToken}
  <LinkSignIn token={linkToken} onSignedIn={() => linkDone(true)} onCancel={() => linkDone(false)} />
{:else if view === 'loading'}
  <main class="center muted"><span class="draw"><Logo size={64} /></span><p>Reading your Workers…</p></main>
{:else if view === 'error' && route === 'settings'}
  <!-- Reachable without the overview, so that a setting that breaks it can be changed back. -->
  <main class="page">
    <div class="card empty"><p role="alert">The overview could not load: {error}</p><button onclick={load}>Try again</button></div>
    {#if settingsPage.page}
      {@const Settings = settingsPage.page}
      <Settings workers={[]} groups={[]} account={selected} onAccountsChanged={load} onSaved={configSaved} onSignedOut={signedOut} onUnauthorized={() => signedOut()} />
    {:else}{@render arriving(settingsPage.failed)}{/if}
  </main>
{:else if view === 'error'}
  <main class="center"><p role="alert">{error}</p><button onclick={load}>Try again</button><a href="#/settings">Open Settings</a></main>
{:else if data && data.setupDone === false}
  {#if setupPage.page}
    {@const Setup = setupPage.page}
    <Setup onDone={load} onSignedOut={signedOut} onUnauthorized={() => signedOut()} />
  {:else}<main class="center">{@render arriving(setupPage.failed)}</main>{/if}
{:else if data}
  <header class="top">
    <div class="top-inner" class:multi>
      <a class="brand" href="#/" aria-label="Ambersight overview"><Logo size={28} /><span class="wordmark">ambersight</span></a>
      {#if multi && accounts}
        <label class="acct-switch" title="Account">
          <span class="sr-only">Account</span>
          <select value={selected ?? ''} onchange={(e) => selectAccount(e.currentTarget.value)}>
            {#each sortBy(accounts, (x) => x.label) as a (a.id)}
              <option value={a.id}>{a.label}{a.findings.critical ? ` · ${a.findings.critical} critical` : ''}</option>
            {/each}
          </select>
          <Icon name="chevron" size={14} />
        </label>
      {/if}
      <span class="spacer" aria-hidden="true"></span>

      {#if searchable}
        <div class="search" class:filled={!!query}>
          <label class="search-field">
            <span class="sr-only">{searchLabel}</span>
            <Icon name="search" size={16} />
            <input type="search" placeholder={searchLabel} autocomplete="off" spellcheck="false" bind:value={query} bind:this={searchEl} />
          </label>
          {#if query}
            <button type="button" class="clear" aria-label="Clear search" onclick={() => { query = ''; searchEl?.focus(); }}><Icon name="close" size={14} /></button>
          {:else}
            <button type="button" class="go" onclick={() => (palette = true)} title="Go to a Worker or page" aria-label="Go to a Worker or page ({goKey})">{goKey}</button>
          {/if}
        </div>
      {:else}
        <button type="button" class="icon-btn" onclick={() => (palette = true)} aria-label="Go to ({goKey})" title="Go to a Worker or page ({goKey})"><Icon name="command" size={16} /></button>
      {/if}

      <div class="scan" class:busy={scanning}>
        {#if showing}
          <span class="scanned" title={data.lastScanAt ? `Last scan ${new Date(data.lastScanAt).toUTCString()}` : 'No scan yet'}>
            <span class="live" class:stale={!data.lastScanAt}></span>{timeAgo(data.lastScanAt, clock)}
          </span>
        {/if}
        <button type="button" class="scan-btn" onclick={scanNow} disabled={scanning} aria-live="polite">
          <span class="scan-icon" class:spin={scanning}><Icon name="refresh" size={16} /></span>
          <span>{scanning ? 'Scanning' : 'Scan now'}</span>
        </button>
      </div>

      <span class="divider" aria-hidden="true"></span>

      <button type="button" class="theme" role="switch" aria-checked={theme === 'dark'} aria-label="Dark theme" title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'} onclick={toggleTheme}>
        <span class="thumb" aria-hidden="true"></span>
        <span class="opt" class:on={theme === 'light'} aria-hidden="true"><Icon name="sun" size={14} /></span>
        <span class="opt" class:on={theme === 'dark'} aria-hidden="true"><Icon name="moon" size={14} /></span>
      </button>
      <button type="button" class="icon-btn" onclick={signOut} aria-label="Sign out" title="Sign out"><Icon name="logout" size={16} /></button>
    </div>

    <div class="nav-bar">
      <nav class="nav-inner" aria-label="Main">
        {#each NAV_GROUPS as g, gi (g.id)}
          {#if gi > 0 && g.id !== 'config'}<span class="nav-sep" aria-hidden="true"></span>{/if}
          <div class="nav-group" class:push={g.id === 'config'} role="group" aria-label={g.label || 'Configuration'}>
            {#if g.label}<span class="nav-group-label" aria-hidden="true">{g.label}</span>{/if}
            {#each g.items as n (n.route)}
              {@const badge = navBadge[n.route]}
              <a href={n.href} aria-label={n.label} title={badge?.title ?? n.label} aria-current={route === n.route ? 'page' : undefined}>
                <Icon name={n.icon} size={15} />
                <span>{n.label}</span>
                {#if badge}<span class="nav-badge {badge.tone}">{badge.text}</span>{/if}
              </a>
            {/each}
          </div>
        {/each}
      </nav>
    </div>
  </header>

  {#if offline}
    <div class="banner">
      <div class="banner-inner warn" role="status">
        <Icon name="warning" size={18} />
        <p class="banner-text">You are offline. This is the data from the last time these pages loaded, at most 7 days ago; it updates when you are back online. The Timeline and Worker pages need a connection.</p>
      </div>
    </div>
  {:else if copyFrom}
    <div class="banner">
      <div class="banner-inner warn" role="status">
        <Icon name="warning" size={18} />
        <p class="banner-text">Ambersight's server cannot be reached. This page shows the copy this browser kept {timeAgo(copyFrom, clock)}.</p>
        <button type="button" onclick={load}>Try again</button>
      </div>
    </div>
  {:else if error && showing}
    <div class="banner">
      <div class="banner-inner warn" role="alert">
        <Icon name="warning" size={18} />
        <p class="banner-text">The overview could not be refreshed: {error} What you see is from {timeAgo(new Date(loadedAt).toISOString(), clock)}.</p>
        <button type="button" onclick={load}>Try again</button>
      </div>
    </div>
  {/if}
  {#if data.update && dismissed !== data.update.latest}
    <div class="banner">
      <div class="banner-inner update" role="status">
        <Icon name="download" size={18} />
        <p class="banner-text">Ambersight <strong>{data.update.latest}</strong> is out; you run {data.update.current}. {#if httpUrl(data.update.url)}<a href={httpUrl(data.update.url)} target="_blank" rel="noopener noreferrer">What's new</a>{/if}</p>
        <button type="button" class="icon-btn" aria-label="Dismiss update notice" onclick={() => dismissUpdate(data!.update!.latest)}><Icon name="close" size={14} /></button>
      </div>
    </div>
  {/if}
  {#if showing && data.scanHealth?.failures}
    <div class="banner">
      <div class="banner-inner warn" role="alert">
        <Icon name="warning" size={18} />
        <p class="banner-text">
          The last {data.scanHealth.failures === 1 ? 'scan' : `${data.scanHealth.failures} scans`}{multi && data.account ? ` of ${data.account.label}` : ''} failed: {data.scanHealth.lastError}
          The overview shows the data from the last scan that worked{data.lastScanAt ? ` (${timeAgo(data.lastScanAt, clock)})` : ''}.
        </p>
      </div>
    </div>
  {:else if stale}
    <div class="banner">
      <div class="banner-inner warn" role="status">
        <Icon name="warning" size={18} />
        <p class="banner-text">No scan for {timeAgo(data.lastScanAt, clock).replace(' ago', '')}. Check that Ambersight's Cron Trigger is still attached (<strong>Workers & Pages › ambersight › Settings › Trigger events</strong>), or press <strong>Scan now</strong>.</p>
      </div>
    </div>
  {/if}
  {#if notice}
    <div class="banner">
      <div class="banner-inner {notice.tone}" role="status">
        <Icon name={notice.tone === 'ok' ? 'healthy' : 'warning'} size={18} />
        <p class="banner-text">{notice.text}</p>
        <button type="button" class="icon-btn" aria-label="Dismiss" onclick={() => (notice = null)}><Icon name="close" size={14} /></button>
      </div>
    </div>
  {/if}

  <main class="page">
    {#if route === 'accounts' && multi}
      <Accounts {accounts} error={accountsError} onRetry={loadAccounts} {selected} {query} onSelect={selectAccount} />
    {:else if route === 'worker' && routeArg}
      {#if workerPage.page}
        {@const Worker = workerPage.page}
        {#key `${routeArg}|${selected}`}
          <Worker name={routeArg} params={routeParams} account={selected} onUnauthorized={() => signedOut()}
            onAcknowledge={acknowledge} onSnooze={snooze} onRestore={restore} />
        {/key}
      {:else}{@render arriving(workerPage.failed)}{/if}
    {:else if route === 'analytics'}
      {#if analyticsPage.page}
        {@const Analytics = analyticsPage.page}
        <Analytics params={routeParams} account={selected} {query} onUnauthorized={() => signedOut()} />
      {:else}{@render arriving(analyticsPage.failed)}{/if}
    {:else if route === 'findings'}
      <Findings params={routeParams} account={selected} {query} onUnauthorized={() => signedOut()} onChange={changed} />
    {:else if route === 'timeline'}
      <Timeline groups={(showing && data.groups) || []} {query} account={selected} onUnauthorized={() => signedOut()} />
    {:else if route === 'resources'}
      <Resources {query} account={selected} onUnauthorized={() => signedOut()} />
    {:else if route === 'packages'}
      {#if packagesPage.page}
        {@const Packages = packagesPage.page}
        <Packages {query} account={selected} onUnauthorized={() => signedOut()} />
      {:else}{@render arriving(packagesPage.failed)}{/if}
    {:else if route === 'settings' && !settingsPage.page}
      {@render arriving(settingsPage.failed)}
    {:else if route === 'settings'}
      {@const Settings = settingsPage.page!}
      <Settings
        params={routeParams}
        workers={showing ? data.workers.map((w) => w.name) : []}
        groups={(showing && data.groups) || []}
        account={selected}
        accountCount={data.accountCount}
        features={data.features ?? null}
        onAccountsChanged={load}
        onSaved={configSaved}
        onSignedOut={signedOut}
        onUnauthorized={() => signedOut()}
      />
    {:else if !showing}
      {#if error}
        <div class="card empty"><p role="alert">{error}</p><button type="button" onclick={load}>Try again</button></div>
      {:else}
        <div class="card empty muted" aria-busy="true"><p>Loading this account…</p></div>
      {/if}
    {:else}
      {#key selected}<SinceLastVisit account={selected} />{/key}
      <Overview {data} {query} scanInterval={config ? interval : null} mutedChecks={config?.mutedChecks ?? []} onAcknowledge={acknowledge} onSnooze={snooze} onBulk={bulk} onMute={mute} />
    {/if}

    {#if palette}<CommandPalette {commands} onClose={() => (palette = false)} />{/if}

    <footer class="foot muted">
      {#if showing}Last scan {timeAgo(data.lastScanAt, clock)} · {/if}Read-only · Runs in your own Cloudflare account ·
      <a href="https://github.com/jntegz/ambersight" target="_blank" rel="noopener noreferrer">Source (AGPL-3.0)</a>
      <br />Created by <a href="https://jantegze.com" target="_blank" rel="noopener">Jan Tegze</a>
    </footer>
  </main>
{/if}

<style>
  .foot { font-size: 12px; line-height: 18px; text-align: center; padding: 24px 0; margin-top: 16px; }
  .center { min-height: 100vh; display: grid; place-content: center; justify-items: center; gap: 16px; }

  /* Header */
  .top {
    position: sticky; top: 0; z-index: 10; border-bottom: 1px solid var(--line);
    background: color-mix(in srgb, var(--paper) 82%, transparent); backdrop-filter: saturate(1.4) blur(12px);
  }
  .top-inner { max-width: 1200px; margin: 0 auto; padding: 12px 24px; display: flex; align-items: center; gap: 8px; }
  .brand { display: flex; align-items: center; gap: 10px; flex: 1; }
  .wordmark { font-size: 19px; font-weight: 600; letter-spacing: -0.03em; }
  /* Every header control is a 36px pill on the same surface + hairline. */
  .search, .scan, .theme, .icon-btn { height: 36px; border: 1px solid var(--line); border-radius: 999px; background: var(--surface); }

  .search {
    display: flex; align-items: center; padding: 0 6px 0 12px; margin-right: 4px; color: var(--ink-muted);
    transition: border-color 150ms, box-shadow 150ms;
  }
  .search:hover { border-color: color-mix(in srgb, var(--ink-muted) 45%, var(--line)); }
  .search:focus-within { border-color: color-mix(in srgb, var(--accent) 70%, var(--line)); box-shadow: 0 0 0 4px color-mix(in srgb, var(--accent) 12%, transparent); }
  .search-field { display: flex; align-items: center; gap: 8px; height: 100%; cursor: text; }
  .search input {
    width: 180px; height: 100%; padding: 0; border: 0; outline: 0; background: transparent; color: var(--ink); font-size: 14px;
    transition: width 200ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  .search:focus-within input, .search.filled input { width: 240px; }
  .search input::placeholder { color: var(--ink-muted); opacity: 1; }
  .search input::-webkit-search-cancel-button { display: none; }
  .search :global(svg) { flex: none; }
  .search:focus-within .go { opacity: 0; }
  .go {
    display: grid; place-items: center; min-width: 22px; height: 22px; min-height: 22px; margin-left: 4px; padding: 0 6px;
    font: 500 11px/1 var(--font); color: var(--ink-muted); white-space: nowrap;
    border: 1px solid var(--line); border-radius: 6px; background: var(--paper);
  }
  .go:hover { color: var(--ink); border-color: var(--ink-muted); }
  .clear {
    display: grid; place-items: center; width: 22px; min-height: 22px; height: 22px; margin-left: 4px; padding: 0;
    border: 0; border-radius: 50%; background: var(--line); color: var(--ink);
  }
  .clear:hover { background: color-mix(in srgb, var(--ink-muted) 40%, var(--line)); }

  /* Scan: last-scan status and the action share one pill. */
  .scan { display: flex; align-items: center; padding: 3px; gap: 2px; }
  .scanned { display: inline-flex; align-items: center; gap: 8px; padding: 0 10px 0 9px; font-size: 13px; color: var(--ink-muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
  .live { width: 7px; height: 7px; border-radius: 50%; background: var(--healthy); box-shadow: 0 0 0 3px color-mix(in srgb, var(--healthy) 22%, transparent); }
  .live.stale { background: var(--ink-muted); box-shadow: none; }
  .busy .live { background: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 22%, transparent); }
  @media (prefers-reduced-motion: no-preference) { .busy .live { animation: pulse 1s ease-in-out infinite alternate; } }
  @keyframes pulse { to { box-shadow: 0 0 0 5px color-mix(in srgb, var(--accent) 10%, transparent); } }
  .scan-btn {
    display: inline-flex; align-items: center; gap: 6px; height: 28px; min-height: 28px; padding: 0 12px 0 10px; min-width: 104px; justify-content: center;
    border: 0; border-radius: 999px; background: var(--button); color: var(--button-text); font-size: 13px; font-weight: 600;
    transition: background 150ms, transform 100ms;
  }
  .scan-btn:hover { background: var(--button-hover); }
  .scan-btn:active { transform: scale(0.97); }
  .scan-btn:disabled { opacity: 1; background: color-mix(in srgb, var(--button) 75%, var(--surface)); }
  .scan-icon { display: inline-flex; }
  .scan-icon :global(svg) { display: block; }

  .acct-switch {
    position: relative; display: inline-flex; align-items: center; height: 36px; margin-left: 12px;
    border: 1px solid var(--line); border-radius: 999px; background: var(--surface); color: var(--ink);
  }
  .acct-switch:hover { border-color: color-mix(in srgb, var(--ink-muted) 45%, var(--line)); }
  .acct-switch select {
    appearance: none; height: 100%; max-width: 220px; padding: 0 30px 0 14px; border: 0; border-radius: 999px;
    background: transparent; color: inherit; font: 500 14px/1 var(--font); cursor: pointer; text-overflow: ellipsis;
  }
  .acct-switch :global(svg) { position: absolute; right: 10px; pointer-events: none; color: var(--ink-muted); }
  /* Header controls keep their size; the search box gives way first. */
  .scan, .theme, .icon-btn, .acct-switch { flex: none; }
  .scan-btn { white-space: nowrap; }

  .divider { width: 1px; height: 20px; margin: 0 4px; background: var(--line); }

  /* Theme switch: sliding thumb behind sun/moon. */
  .theme { position: relative; display: inline-flex; align-items: center; gap: 0; width: 64px; padding: 3px; min-height: 36px; }
  .theme:hover { border-color: color-mix(in srgb, var(--ink-muted) 45%, var(--line)); }
  .thumb {
    position: absolute; top: 3px; left: 3px; width: 28px; height: 28px; border-radius: 50%;
    background: var(--chip); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
    transition: transform 220ms cubic-bezier(0.3, 1.3, 0.5, 1);
  }
  .theme[aria-checked='true'] .thumb { transform: translateX(28px); }
  .opt { position: relative; display: grid; place-items: center; width: 28px; height: 28px; color: var(--ink-muted); transition: color 150ms; }
  .opt.on { color: var(--chip-text); }
  .opt :global(svg) { display: block; }

  .icon-btn { display: grid; place-items: center; width: 36px; padding: 0; color: var(--ink-muted); transition: color 150ms, border-color 150ms; }
  .icon-btn:hover { color: var(--ink); border-color: color-mix(in srgb, var(--ink-muted) 45%, var(--line)); }
  .icon-btn :global(svg) { display: block; }
  .spin { display: inline-flex; }
  @media (prefers-reduced-motion: no-preference) { .spin { animation: spin 900ms linear infinite; } }
  @keyframes spin { to { transform: rotate(360deg); } }

  /* Navigation bar: grouped into Monitor / Track / Settings so every page keeps its label. */
  .spacer { flex: 1; }
  .brand { flex: none; text-decoration: none; color: var(--ink); }
  .nav-bar { border-top: 1px solid color-mix(in srgb, var(--line) 75%, transparent); }
  .nav-inner {
    max-width: 1200px; margin: 0 auto; padding: 6px 24px; display: flex; align-items: center; gap: 6px;
    overflow-x: auto; scrollbar-width: none;
  }
  .nav-inner::-webkit-scrollbar { display: none; }
  .nav-group { display: flex; align-items: center; gap: 2px; flex: none; }
  .nav-group.push { margin-left: auto; }
  .nav-group-label {
    font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.08em;
    color: var(--ink-muted); opacity: 0.72; padding: 0 6px 0 2px; user-select: none;
  }
  .nav-sep { width: 1px; height: 18px; margin: 0 6px; background: var(--line); flex: none; }
  .nav-group a {
    display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 11px; border-radius: 999px;
    font-size: 13px; font-weight: 500; color: var(--ink-muted); text-decoration: none; white-space: nowrap;
    transition: color 150ms, background 150ms;
  }
  .nav-group a:hover { color: var(--ink); background: color-mix(in srgb, var(--ink-muted) 10%, transparent); }
  .nav-group a[aria-current='page'] { color: var(--ink); background: var(--surface); box-shadow: inset 0 0 0 1px var(--line); }
  .nav-group a[aria-current='page'] :global(svg) { color: var(--accent); }
  .nav-badge {
    font-size: 11px; font-weight: 600; line-height: 1; padding: 2px 6px; border-radius: 999px;
    font-variant-numeric: tabular-nums;
  }
  .nav-badge.crit { background: color-mix(in srgb, var(--critical) 16%, transparent); color: var(--critical); }
  .nav-badge.warn { background: var(--chip); color: var(--chip-text); }
  .nav-badge.muted { background: var(--line); color: var(--ink-muted); font-weight: 500; }

  /* Banners under the header */
  .banner { max-width: 1200px; margin: 16px auto 0; padding: 0 24px; }
  .banner-inner {
    display: flex; align-items: center; gap: 12px; padding: 10px 10px 10px 14px; border-radius: var(--radius-card);
    font-size: 14px; line-height: 20px; border: 1px solid var(--line); background: var(--surface);
  }
  .banner-inner.update { border-color: color-mix(in srgb, var(--accent) 35%, var(--line)); background: color-mix(in srgb, var(--accent) 7%, var(--surface)); }
  .banner-inner.update > :global(svg) { color: var(--accent); flex: none; }
  .banner-inner.warn > :global(svg) { color: var(--accent); flex: none; }
  .banner-inner.ok > :global(svg) { color: var(--healthy); flex: none; }
  .banner-text { flex: 1; }
  .banner-text a { font-weight: 600; }
  .banner .icon-btn { width: 30px; height: 30px; border-color: transparent; background: transparent; }

  @media (max-width: 1020px) {
    .scanned { display: none; }
    .search input { width: 140px; }
    .search:focus-within input, .search.filled input { width: 190px; }
    .acct-switch select { max-width: 160px; }
  }
  @media (max-width: 820px) {
    .nav-group-label { display: none; }
  }
  @media (max-width: 760px) {
    .top-inner { flex-wrap: wrap; padding: 10px 16px; }
    .nav-inner { padding: 6px 16px; }
    .acct-switch { order: 2; margin-left: 0; width: 100%; }
    .acct-switch select { max-width: none; width: 100%; }
    .scanned, .divider { display: none; }
    .search { order: 3; width: 100%; margin: 0; }
    .search-field { flex: 1; }
    .search input, .search:focus-within input, .search.filled input { width: 100%; }
    .go { display: none; }
    .banner { padding: 0 16px; }
  }
</style>
