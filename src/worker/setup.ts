// Setup wizard: verify the token, detect account and plan, refuse write scopes.
// SPDX-License-Identifier: AGPL-3.0-only

import { passphraseProblem } from '../shared/passphrase';
import { unexpectedPermissions } from '../shared/token';
import { passkeyCount } from './auth';
import type { SetupStatus } from '../shared/types';
import { CfClient } from './cf';
import { configFrom, getSettings, listAccounts, pinnedAccounts, type Preloaded } from './db';
import { aiSummaryProblem } from './digest';
import type { Env } from './env';
import { operatorAddresses, recipients as allowedRecipients, SYSTEM_ALERT_UNDELIVERED, webhookKind } from './notify';
import { repoAllowlist } from './packages';
import { safeError } from './redact';

/**
 * Permission groups that can change something: every one whose name does not end in "Read". A list of
 * words that sound like changes would let through a name nobody thought of, such as "Zero Trust: Seats".
 */
export function writeScopes(permissions: string[]): string[] {
  return [...new Set(permissions.filter((p) => !/\bread$/i.test(p.trim())))];
}

/**
 * `accountId` previews another account the token can see; CF_ACCOUNT_ID always wins. `local` leaves out
 * everything Cloudflare has to be asked for, which takes a second or two: the token was not checked
 * then, and `accounts` holds only the watched ones. `known`: what the request has read already.
 */
export async function setupStatus(env: Env, opts: { accountId?: string; behindAccess?: boolean; local?: boolean; known?: Preloaded } = {}): Promise<Omit<SetupStatus, 'database'>> {
  const [settings, passkeys, rows] = await Promise.all([
    opts.known?.settings ?? getSettings(env.DB),
    passkeyCount(env.DB),
    opts.known?.accounts ?? listAccounts(env.DB, true),
  ]);
  const pinned = pinnedAccounts(env.CF_ACCOUNT_ID);
  const watched = pinned ?? rows.filter((a) => a.enabled === 1).map((a) => a.id);
  const recipients = allowedRecipients(env);
  const operators = operatorAddresses(env, configFrom(settings), watched);
  const base: Omit<SetupStatus, 'database'> = {
    tokenActive: false,
    tokenError: null,
    accountId: null,
    accountName: null,
    detectedPlan: null,
    writeScopes: null,
    readScopes: null,
    extraScopes: [],
    email: { configured: Boolean(env.EMAIL && env.EMAIL_FROM && recipients.length), from: env.EMAIL_FROM || null, to: recipients, operators, systemAlertUndelivered: operators.length ? null : (settings[SYSTEM_ALERT_UNDELIVERED] ?? null) },
    webhook: { configured: Boolean(env.WEBHOOK_URL), kind: env.WEBHOOK_URL ? webhookKind(env.WEBHOOK_URL) : null },
    setupDone: settings.setup_done === '1',
    passphraseFromSettings: Boolean(settings.passphrase_hash),
    // With a passkey the deploy-time passphrase no longer signs in, so its strength stops mattering.
    passphraseWeak: !passkeys && !settings.passphrase_hash && Boolean(env.ADMIN_PASSPHRASE) && passphraseProblem(env.ADMIN_PASSPHRASE) !== null,
    passkeys,
    accounts: [],
    watched,
    accountPinned: Boolean(pinned),
    behindAccess: opts.behindAccess ?? false,
    githubRepoAllowlist: repoAllowlist(env.GITHUB_REPO_ALLOWLIST),
    aiSummaryProblem: env.AI ? aiSummaryProblem(settings, configFrom(settings)) : null,
  };
  if (opts.local) return { ...base, accounts: watched.map((id) => ({ id, name: rows.find((a) => a.id === id)?.name ?? id })) };
  if (!env.CF_API_TOKEN || env.CF_API_TOKEN.startsWith('paste-')) return { ...base, tokenError: 'CF_API_TOKEN is not set.' };
  try {
    const accounts = await CfClient.accounts(env.CF_API_TOKEN);
    const account = accounts.find((a) => a.id === (opts.accountId || pinned?.[0] || watched[0])) ?? accounts[0];
    if (!account) return { ...base, tokenError: 'The token cannot see any account. Add Account Settings Read or set CF_ACCOUNT_ID.' };
    const cf = new CfClient(env.CF_API_TOKEN, account.id);
    const [{ token, perms }, detectedPlan] = await Promise.all([
      cf.verifyToken().then(async (token) => ({ token, perms: await cf.tokenPermissions(token.id, token.owner) })),
      cf.detectPlan(),
    ]);
    return {
      ...base,
      tokenActive: token.status === 'active',
      tokenError: token.status === 'active' ? null : `The token is ${token.status}.`,
      accountId: account.id,
      accountName: account.name,
      accounts: accounts.map((a) => ({ id: a.id, name: a.name })),
      detectedPlan,
      writeScopes: perms ? writeScopes(perms) : null,
      readScopes: perms ? perms.filter((p) => !writeScopes([p]).length) : null,
      extraScopes: perms ? unexpectedPermissions(perms).filter((p) => !writeScopes([p]).length) : [],
    };
  } catch (e) {
    return { ...base, tokenError: safeError((e as Error).message) };
  }
}
