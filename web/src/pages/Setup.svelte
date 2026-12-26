<!-- First-run setup: 1 check the API token, 2 protect the dashboard, 3 notifications. Shown until setup is complete. -->
<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script lang="ts">
  import { onMount } from 'svelte';
  import { DB_REGIONS, FAR_MS } from '../../../src/shared/dbRegion';
  import { TOKEN_TEMPLATE_URL } from '../../../src/shared/token';
  import type { SetupStatus } from '../../../src/shared/types';
  import CopyButton from '../components/CopyButton.svelte';
  import Icon from '../components/Icon.svelte';
  import Logo from '../components/Logo.svelte';
  import NotifyChannels from '../components/settings/NotifyChannels.svelte';
  import PassphraseForm from '../components/settings/PassphraseForm.svelte';
  import Passkeys from '../components/settings/Passkeys.svelte';
  import { api, ApiError, NOT_SIGNED_IN } from '../lib/api';

  let { onDone, onSignedOut, onUnauthorized }: {
    onDone: () => void;
    onSignedOut: (message: string) => void;
    onUnauthorized: () => void;
  } = $props();

  const STEPS = [
    { title: 'Connect', text: 'Check the API token' },
    { title: 'Protect', text: 'Lock down the dashboard' },
    { title: 'Notify', text: 'Choose where alerts go' },
  ];
  let step = $state(0);
  let status = $state<SetupStatus | null>(null);
  let checking = $state(false);
  let loadError = $state('');
  let confirmReadOnly = $state(false);
  let changePass = $state(false);
  let pending = $state<{ current: string; next: string } | null>(null);
  let finishing = $state(false);
  let finishError = $state('');
  /** Account whose token check is shown: the first ticked one. */
  let account = $state('');
  /** Accounts ticked in step 1 when the token can see several. */
  let picked = $state<string[]>([]);

  async function check() {
    checking = true;
    loadError = '';
    try {
      status = await api.setup(account || undefined);
      account = status.accountId ?? '';
      if (!picked.length) picked = status.watched.length ? [...status.watched] : account ? [account] : [];
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) onUnauthorized();
      else loadError = (e as Error).message;
    } finally {
      checking = false;
    }
  }
  onMount(check);

  const tokenOk = $derived(!!status?.tokenActive && (status.writeScopes?.length === 0 || (status.writeScopes == null && confirmReadOnly)) && (status.accounts.length <= 1 || status.accountPinned || picked.length > 0));

  /** Whether the deploy-time passphrase was too weak, before any passkey made that moot. */
  let weakAtDeploy: boolean | null = null;
  function passkeysChanged(count: number) {
    if (!status) return;
    weakAtDeploy ??= status.passphraseWeak;
    status = { ...status, passkeys: count, passphraseWeak: count ? false : weakAtDeploy };
    // The passphrase cannot be replaced once a passkey exists: it only recovers.
    if (count) {
      pending = null;
      changePass = false;
    }
  }

  async function finish() {
    finishing = true;
    finishError = '';
    try {
      // The passphrase change is part of this one request: both happen, or neither does.
      await api.completeSetup({
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        ...(status?.writeScopes == null && confirmReadOnly ? { confirmReadOnly: true as const } : {}),
        ...(picked.length ? { accountIds: picked } : status?.accountId ? { accountId: status.accountId } : {}),
        ...(pending ? { replacePassphrase: pending } : {}),
      });
      if (pending) {
        onSignedOut('Setup is done and the passphrase changed. Sign in with the new passphrase; the first scan is running.');
        return;
      }
      onDone();
    } catch (e) {
      if (e instanceof ApiError && e.status === 401 && e.code === NOT_SIGNED_IN) onUnauthorized();
      else if (e instanceof ApiError && e.status === 401) {
        // The current passphrase was wrong. Nothing was saved, so ask for it again in the step before.
        pending = null;
        changePass = true;
        finishError = `${e.message} Setup is not finished. Go back and enter it again.`;
      } else finishError = (e as Error).message;
    } finally {
      finishing = false;
    }
  }
</script>

<main class="setup">
  <aside class="rail">
    <div class="brand"><Logo size={32} label="Ambersight" /><span class="wordmark">ambersight</span></div>
    <p class="welcome">Let's get your fleet on one page. Three short steps; nothing here changes your Workers.</p>
    <ol class="steps">
      {#each STEPS as s, i (s.title)}
        <li class:done={i < step} class:current={i === step}>
          <span class="dot">{#if i < step}<Icon name="check" size={14} />{:else}{i + 1}{/if}</span>
          <span><strong>{s.title}</strong><span class="muted">{s.text}</span></span>
        </li>
      {/each}
    </ol>
  </aside>

  <section class="card panel" aria-labelledby="step-title">
    <p class="eyebrow muted">Step {step + 1} of {STEPS.length}</p>

    {#if step === 0}
      <h1 id="step-title">Check the API token</h1>
      <p class="lead">Ambersight reads your account with the <span class="mono">CF_API_TOKEN</span> secret. It must be read-only.</p>

      {#if loadError}
        <p class="error-text" role="alert">{loadError}</p>
      {:else if !status}
        <p class="muted" aria-busy="true">Checking the token…</p>
      {:else}
        <ul class="checks">
          <li class={status.tokenActive ? 'ok' : 'bad'}>
            <Icon name={status.tokenActive ? 'healthy' : 'critical'} size={20} />
            <div>
              <p class="c-title">{status.tokenActive ? 'Token is active' : 'Token does not work'}</p>
              <p class="muted">{status.tokenActive ? `Account: ${status.accountName ?? status.accountId ?? 'unknown'}${status.detectedPlan ? ` · ${status.detectedPlan} plan` : ''}` : (status.tokenError ?? 'Set CF_API_TOKEN with wrangler secret put and deploy again.')}</p>
              {#if status.tokenError}
                <a class="token-link" href={TOKEN_TEMPLATE_URL} target="_blank" rel="noopener noreferrer"><Icon name="key" size={16} /> Create a read-only token <Icon name="external" size={14} /></a>
                <p class="muted next-step">Then update the <span class="mono">CF_API_TOKEN</span> secret in your Worker's settings and press Check again.</p>
              {/if}
            </div>
          </li>
          {#if status.tokenActive && status.accounts.length > 1 && !status.accountPinned}
            <li class="warn">
              <Icon name="warning" size={20} />
              <div>
                <p class="c-title">This token can see {status.accounts.length} accounts</p>
                <p class="muted">Tick the ones to watch. One install scans them all in turn; you can change the list later in <strong>Settings › Accounts</strong>.</p>
                <fieldset class="account-list" disabled={checking}>
                  <legend class="sr-only">Accounts to watch</legend>
                  {#each status.accounts as a (a.id)}
                    <label class="account-option">
                      <input type="checkbox" value={a.id} bind:group={picked} />
                      <span>{a.name}</span>
                    </label>
                  {/each}
                </fieldset>
                {#if !picked.length}<p class="error-text">Tick at least one account.</p>{/if}
              </div>
            </li>
          {/if}
          {#if status.tokenActive && !status.detectedPlan}
            <li class="warn">
              <Icon name="warning" size={20} />
              <div>
                <p class="c-title">Plan not detected</p>
                <p class="muted">The token cannot read billing, so Ambersight uses the <span class="mono">PLAN</span> value from <span class="mono">wrangler.jsonc</span> (Free unless you changed it). If you are on Workers Paid, set it in <strong>Settings › General › Cloudflare plan</strong> after setup.</p>
              </div>
            </li>
          {/if}
          {#if status.tokenActive}
            {#if status.writeScopes == null}
              <li class="warn">
                <Icon name="warning" size={20} />
                <div>
                  <p class="c-title">Permissions could not be read</p>
                  <p class="muted">This token cannot list its own permissions. Check it in the Cloudflare dashboard and confirm it only has <strong>Read</strong> permissions. Ambersight will not be able to check it later either, and will show that as a finding.</p>
                  <label class="confirm"><input type="checkbox" bind:checked={confirmReadOnly} /> I confirm this token is read-only</label>
                </div>
              </li>
            {:else if status.writeScopes.length}
              <li class="bad">
                <Icon name="critical" size={20} />
                <div>
                  <p class="c-title">Token can make changes</p>
                  <p class="muted">Ambersight never writes, but a leaked token could. Create a new token with read permissions only, then run <span class="mono">wrangler secret put CF_API_TOKEN</span>.</p>
                  <div class="chips">{#each status.writeScopes as s (s)}<span class="tag-chip bad-chip">{s}</span>{/each}</div>
                  <a class="token-link" href={TOKEN_TEMPLATE_URL} target="_blank" rel="noopener noreferrer"><Icon name="key" size={16} /> Create a read-only token <Icon name="external" size={14} /></a>
                </div>
              </li>
            {:else}
              <li class="ok">
                <Icon name="shield" size={20} />
                <div>
                  <p class="c-title">Read-only, as it should be</p>
                  {#if status.readScopes?.length}<div class="chips">{#each status.readScopes as s (s)}<span class="tag-chip">{s}</span>{/each}</div>{/if}
                  {#if status.extraScopes.length}<p class="muted">Ambersight has no use for {status.extraScopes.join(', ')}. You can go on, and take {status.extraScopes.length === 1 ? 'it' : 'them'} off the token in the Cloudflare dashboard.</p>{/if}
                </div>
              </li>
            {/if}
          {/if}
          {#if status.database}
            {@const db = status.database}
            {@const to = db.suggested}
            <li class={db.far ? 'warn' : 'ok'}>
              <Icon name={db.far ? 'warning' : 'healthy'} size={20} />
              <div>
                <p class="c-title">{db.far ? 'Your database is far from you' : db.ms < FAR_MS ? 'Your database is close to you' : 'Where your database runs'}</p>
                {#if db.far && to}
                  <p class="muted">It runs in <strong>{DB_REGIONS[db.region]}</strong>, and a trip there and back takes about {db.ms} ms. Every page waits for one to three of them. <strong>{DB_REGIONS[to]}</strong> should be closer.{#if !status.setupDone}{' '}A database cannot be moved later without copying its data, but yours is still empty, so now is the time.{/if} You can also continue and leave it as it is.</p>
                  {#if status.setupDone}
                    <p class="muted next-step">See <a href="https://github.com/jntegz/ambersight/blob/main/docs/configuration.md#where-the-database-runs" target="_blank" rel="noopener noreferrer">how to move it with its data</a>.</p>
                  {:else}
                    {@const name = `ambersight-${to.toLowerCase()}`}
                    {@const command = `npx wrangler d1 create ${name} --location=${to.toLowerCase()} --binding=DB`}
                    <details class="move">
                      <summary>How to use a database in {DB_REGIONS[to]}</summary>
                      <p class="c-title">Installed with the Deploy button</p>
                      <ol>
                        <li>In the Cloudflare dashboard open <strong>D1 SQL Database</strong> and choose <strong>Create database</strong>. Name it <span class="mono">{name}</span> and set <strong>Location</strong> to {DB_REGIONS[to]}.</li>
                        <li>In your copy of the repository, open <span class="mono">wrangler.jsonc</span>. Under <span class="mono">d1_databases</span>, set <span class="mono">database_name</span> to <span class="mono">{name}</span> and <span class="mono">database_id</span> to the new database's ID. Add that line if it is not there. Commit.</li>
                      </ol>
                      <p class="c-title">Installed from the terminal</p>
                      <ol>
                        <li>
                          Create the database. This also writes it into <span class="mono">wrangler.jsonc</span>.
                          <div class="cmd"><code class="mono">{command}</code><CopyButton text={() => command} title="Copy this command" /></div>
                        </li>
                        <li>Deploy: <span class="mono">npm run deploy</span></li>
                      </ol>
                      <p class="muted">When the deploy is done, reload this page and sign in again. Once this line names the new region, delete the old database.</p>
                    </details>
                  {/if}
                {:else}
                  <p class="muted">{DB_REGIONS[db.region]}, about {db.ms} ms there and back.{#if db.ms >= FAR_MS && db.region === to}{' '}No other region should be closer to you.{/if}</p>
                {/if}
              </div>
            </li>
          {/if}
        </ul>
      {/if}

      <div class="actions">
        <button type="button" class="ghost" onclick={check} disabled={checking}><Icon name="refresh" size={16} /> {checking ? 'Checking…' : 'Check again'}</button>
        <button type="button" class="primary" disabled={!tokenOk} onclick={() => (step = 1)}>Continue <Icon name="arrow" size={16} /></button>
      </div>
    {:else if step === 1}
      <h1 id="step-title">Protect the dashboard</h1>
      {#if status?.behindAccess}
        <p class="lead">This visit came through <strong>Cloudflare Access</strong>. That is the setup we recommend. Add a passkey too, so the dashboard's own sign-in is as strong as the gate in front of it.</p>
        <ul class="checks"><li class="ok"><Icon name="shield" size={20} /><div><p class="c-title">Protected by Cloudflare Access</p><p class="muted">This address is behind your Access policy. Make sure every other address of this Worker is too: turn off <code>workers_dev</code> in wrangler.jsonc if you use a custom domain.</p></div></li></ul>
      {:else}
        <p class="lead">On a public address, anyone can reach the sign-in page. Add a passkey below, so a guessed or leaked passphrase no longer gets in. For more, put <strong>Cloudflare Access</strong> in front of it, so nobody reaches the sign-in page without passing your login first. It is free for small teams.</p>

        <ol class="guide">
          <li><span class="n">1</span><p>In the Cloudflare dashboard open <strong>Workers & Pages</strong>, then this Worker, then the <strong>Access</strong> tab.</p></li>
          <li><span class="n">2</span><p>Choose <strong>Protect this Worker behind Access</strong>, select <strong>All traffic</strong> and apply. This covers <span class="mono">{location.host}</span> and every other address of this Worker.</p></li>
          <li><span class="n">3</span><p>Edit the policy so it allows only you or your team, for example <strong>Emails</strong> › your address.</p></li>
        </ol>
        <a class="doc-link" href="https://developers.cloudflare.com/workers/configuration/cloudflare-access/" target="_blank" rel="noopener noreferrer">Cloudflare Access for Workers <Icon name="external" size={14} /></a>
      {/if}

      <div class="pass-box">
        <div class="pass-head">
          <div>
            <p class="c-title">Add a passkey</p>
            <p class="muted">Recommended. Sign in with this device's fingerprint, face or PIN. The passphrase then stops signing in and is kept only for recovery.</p>
          </div>
        </div>
        <Passkeys compact onChanged={passkeysChanged} />
      </div>

      {#if !status?.passkeys}
      <div class="pass-box">
        <div class="pass-head">
          <div>
            <p class="c-title">Change the passphrase</p>
            {#if status?.passphraseWeak}
              <p class="error-text">The passphrase set at deploy is too easy to guess. Add a passkey, or choose a stronger passphrase, to continue.</p>
            {:else}
              <p class="muted">Optional. Replaces the one from deploy. Applied when you finish, then you sign in again.</p>
            {/if}
          </div>
          {#if !changePass && !pending}<button type="button" onclick={() => (changePass = true)}><Icon name="key" size={16} /> Change</button>{/if}
        </div>
        {#if pending}
          <p class="success-text"><Icon name="check" size={14} /> New passphrase will be set when you finish. <button type="button" class="link" onclick={() => (pending = null)}>Undo</button></p>
        {:else if changePass}
          <PassphraseForm submitLabel="Use this passphrase" onSubmit={(current, next) => { pending = { current, next }; changePass = false; }} />
        {/if}
      </div>
      {/if}

      <div class="actions">
        <button type="button" class="ghost" onclick={() => (step = 0)}>Back</button>
        <button type="button" class="primary" disabled={status?.passphraseWeak && !status.setupDone && !pending} onclick={() => (step = 2)}>Continue <Icon name="arrow" size={16} /></button>
      </div>
    {:else}
      <h1 id="step-title">Choose where alerts go</h1>
      <p class="lead">Critical problems are emailed right away; everything else goes into a weekly digest. Send a test to make sure it arrives.</p>
      {#if status}<NotifyChannels {status} />{/if}
      <p class="muted small">You can set up channels later and fine-tune routing in Settings → Alerts.</p>

      {#if finishError}<p class="error-text" role="alert">{finishError}</p>{/if}
      <div class="actions">
        <button type="button" class="ghost" onclick={() => (step = 1)} disabled={finishing}>Back</button>
        <button type="button" class="primary" onclick={finish} disabled={finishing || (status?.passphraseWeak && !status.setupDone && !pending)}>{finishing ? 'Finishing…' : 'Finish and start the first scan'}</button>
      </div>
    {/if}
  </section>
</main>

<style>
  .account-list { margin: 8px 0 0; padding: 0; border: 0; display: grid; gap: 6px; }
  .account-option { display: flex; align-items: center; gap: 8px; font-size: 14px; cursor: pointer; }
  .account-option input { width: 16px; height: 16px; accent-color: var(--accent); }
  .setup { min-height: 100vh; display: grid; grid-template-columns: minmax(240px, 320px) minmax(0, 620px); gap: 48px; justify-content: center; align-items: start; padding: 72px 24px; }
  .rail { position: sticky; top: 72px; display: grid; gap: 20px; }
  .brand { display: flex; align-items: center; gap: 10px; }
  .wordmark { font-size: 22px; font-weight: 600; letter-spacing: -0.03em; }
  .welcome { font-size: 15px; line-height: 22px; color: var(--ink-muted); }
  .steps { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
  .steps li { position: relative; display: flex; gap: 12px; align-items: start; padding: 10px 0; }
  .steps li:not(:last-child)::after { content: ''; position: absolute; left: 13px; top: 40px; bottom: -6px; width: 2px; border-radius: 1px; background: var(--line); }
  .steps li.done:not(:last-child)::after { background: var(--accent); }
  .steps strong { display: block; font-size: 14px; line-height: 20px; }
  .steps .muted { display: block; font-size: 13px; line-height: 18px; }
  .dot { flex: none; display: grid; place-items: center; width: 28px; height: 28px; border-radius: 50%; border: 2px solid var(--line); font-size: 13px; font-weight: 600; color: var(--ink-muted); background: var(--paper); }
  .current .dot { border-color: var(--accent); color: var(--accent-text); box-shadow: 0 0 0 4px color-mix(in srgb, var(--accent) 14%, transparent); }
  .done .dot { border-color: var(--button); background: var(--button); color: var(--button-text); }

  .panel { padding: 32px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 18px; }
  @media (prefers-reduced-motion: no-preference) { .panel { animation: rise 420ms cubic-bezier(0.2, 0.8, 0.2, 1); } }
  @keyframes rise { from { opacity: 0; transform: translateY(8px); } }
  .eyebrow { font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.06em; }
  h1 { font-size: 26px; line-height: 32px; font-weight: 600; letter-spacing: -0.02em; margin-top: -10px; }
  .lead { font-size: 15px; line-height: 22px; color: var(--ink-muted); margin-top: -6px; }
  .small { font-size: 13px; }

  .checks { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; }
  .checks li { display: flex; gap: 12px; align-items: start; padding: 14px; border-radius: var(--radius-control); border: 1px solid var(--line); background: var(--paper); font-size: 14px; line-height: 20px; }
  .checks li > :global(svg) { flex: none; margin-top: 1px; }
  .checks .ok > :global(svg) { color: var(--healthy); }
  .checks .warn > :global(svg) { color: var(--accent); }
  .checks .bad { border-color: color-mix(in srgb, var(--critical) 40%, var(--line)); }
  .checks .bad > :global(svg) { color: var(--critical); }
  .c-title { font-weight: 600; font-size: 14px; }
  .checks .muted strong { color: var(--ink); }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .bad-chip { background: color-mix(in srgb, var(--critical) 12%, transparent); color: var(--critical); }
  .token-link {
    display: inline-flex; align-items: center; gap: 6px; margin-top: 10px; padding: 0 12px; height: 34px;
    border-radius: var(--radius-control); background: var(--button); color: var(--button-text);
    font-size: 13px; font-weight: 600; text-decoration: none;
  }
  .token-link:hover { background: var(--button-hover); color: var(--button-text); }
  .next-step { margin-top: 8px; font-size: 13px; line-height: 18px; }
  .next-step .mono { font-size: 12px; color: var(--ink); }
  /* The command scrolls inside its box instead of widening the page. */
  .checks li > div { min-width: 0; }
  .move { margin-top: 10px; font-size: 13px; line-height: 19px; }
  .move summary { cursor: pointer; width: fit-content; color: var(--accent-text); font-weight: 500; }
  .move .c-title { margin-top: 12px; font-size: 13px; }
  .move ol { margin: 6px 0 0; padding-left: 20px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; }
  .move ol li { display: list-item; min-width: 0; padding: 0; border: 0; background: none; font-size: 13px; line-height: 19px; }
  .move .mono { font-size: 12px; overflow-wrap: anywhere; }
  .move > .muted { margin-top: 12px; }
  .cmd { display: flex; align-items: center; gap: 8px; margin-top: 6px; min-width: 0; }
  .cmd code { flex: 1; min-width: 0; overflow-x: auto; white-space: nowrap; padding: 6px 10px; border-radius: 6px; background: var(--line); user-select: all; }
  .confirm { display: inline-flex; align-items: center; gap: 8px; margin-top: 10px; font-weight: 500; cursor: pointer; }
  .confirm input { width: 16px; height: 16px; margin: 0; accent-color: var(--button); }

  .guide { list-style: none; margin: 0; padding: 0; display: grid; gap: 12px; }
  .guide li { display: flex; gap: 12px; align-items: start; font-size: 14px; line-height: 20px; }
  .n { flex: none; display: grid; place-items: center; width: 22px; height: 22px; border-radius: 50%; background: var(--chip); color: var(--chip-text); font-size: 12px; font-weight: 600; }
  .doc-link { display: inline-flex; align-items: center; gap: 4px; font-size: 14px; font-weight: 500; text-decoration: none; justify-self: start; }
  .doc-link:hover { text-decoration: underline; }
  .pass-box { display: grid; gap: 14px; padding: 16px; border: 1px solid var(--line); border-radius: var(--radius-control); background: var(--paper); }
  .pass-head { display: flex; gap: 12px; align-items: start; justify-content: space-between; }
  .pass-head .muted { font-size: 13px; line-height: 18px; margin-top: 2px; }
  .success-text { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .link { min-height: 0; padding: 0; border: 0; background: none; color: var(--accent-text); font-size: 13px; text-decoration: underline; }

  .actions { display: flex; justify-content: space-between; gap: 12px; padding-top: 18px; margin-top: 4px; border-top: 1px solid var(--line); }
  .actions .primary { min-height: 40px; padding: 0 18px; }

  @media (max-width: 860px) {
    .setup { grid-template-columns: 1fr; gap: 24px; padding: 24px 16px; }
    .rail { position: static; }
    .steps { grid-auto-flow: column; }
    .steps li:not(:last-child)::after { display: none; }
    .steps .muted { display: none; }
    .panel { padding: 22px; }
  }
</style>
