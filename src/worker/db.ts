// Small D1 helpers. Bulk writes go through json_each(?) so one statement handles
// any number of rows: D1 allows 50 queries per invocation on the Free plan.
// SPDX-License-Identifier: AGPL-3.0-only

import { defaultConfig, parseConfig, type Config } from '../shared/config';

export type Settings = Record<string, string>;

type Pair = { key: string; value: string };
export const settingsFrom = (rows: unknown[]): Settings => Object.fromEntries((rows as Pair[]).map((r) => [r.key, r.value]));

export async function getSettings(db: D1Database): Promise<Settings> {
  return settingsFrom((await db.prepare('SELECT key, value FROM settings').all<Pair>()).results);
}

/**
 * What a dashboard request has read already, along with its session (index.ts). Each D1 call is a
 * round trip to wherever the database runs, so a view passes this on instead of asking again.
 */
export interface Preloaded {
  settings: Settings;
  /** Every account row, also the ones switched off, in the order of listAccounts. */
  accounts: AccountRow[];
}

export function setSettings(db: D1Database, values: Settings): D1PreparedStatement {
  const rows = Object.entries(values).map(([key, value]) => ({ key, value }));
  return db
    .prepare(
      `INSERT INTO settings (key, value)
       SELECT json_extract(value, '$.key'), json_extract(value, '$.value') FROM json_each(?1) WHERE true
       ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE settings.value IS NOT excluded.value`,
    )
    .bind(JSON.stringify(rows));
}

/**
 * True at most once per `ms` for this key, however many requests arrive together. One settings row
 * per key: the keys come from watched accounts and fixed names, so the rows stay few.
 */
export async function claimCooldown(db: D1Database, key: string, now: Date, ms: number): Promise<boolean> {
  const r = await db
    .prepare(
      `INSERT INTO settings (key, value) VALUES (?1, ?2)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE settings.value <= ?3`,
    )
    .bind(key, now.toISOString(), new Date(now.getTime() - ms).toISOString())
    .run();
  return (r.meta.changes ?? r.meta.rows_written ?? 0) > 0;
}

export function hourFloor(d: Date): Date {
  return new Date(Math.floor(d.getTime() / 3_600_000) * 3_600_000);
}

export function isoHour(d: Date): string {
  return hourFloor(d).toISOString().replace('.000Z', 'Z');
}

export function utcMidnight(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** The saved config, or defaults. An invalid saved config falls back to defaults rather than breaking scans. */
export function configFrom(settings: Settings): Config {
  if (!settings.config) return defaultConfig();
  try {
    return parseConfig(JSON.parse(settings.config));
  } catch {
    return defaultConfig();
  }
}

/** Per-account scan state: last scan, inventory time, dataset availability and so on. */
export async function getAccountState(db: D1Database, account: string): Promise<Settings> {
  return settingsFrom((await accountStateQuery(db, account).all<Pair>()).results);
}

/** The same read as a statement, for a batch. */
export const accountStateQuery = (db: D1Database, account: string) => db.prepare('SELECT key, value FROM account_state WHERE account = ?1').bind(account);

export function setAccountState(db: D1Database, account: string, values: Settings): D1PreparedStatement {
  const rows = Object.entries(values).map(([key, value]) => ({ key, value }));
  return db
    .prepare(
      `INSERT INTO account_state (account, key, value)
       SELECT ?1, json_extract(value, '$.key'), json_extract(value, '$.value') FROM json_each(?2) WHERE true
       ON CONFLICT(account, key) DO UPDATE SET value = excluded.value WHERE account_state.value IS NOT excluded.value`,
    )
    .bind(account, JSON.stringify(rows));
}

export interface AccountRow {
  id: string;
  name: string | null;
  enabled: number;
  detected_plan: string | null;
  added_at: string;
}

export const ACCOUNT_COLUMNS = ['id', 'name', 'enabled', 'detected_plan', 'added_at'];

/** Watched accounts, oldest first. `all` includes the ones switched off. */
export async function listAccounts(db: D1Database, all = false): Promise<AccountRow[]> {
  const { results } = await db
    .prepare(`SELECT ${ACCOUNT_COLUMNS.join(', ')} FROM accounts ${all ? '' : 'WHERE enabled = 1'} ORDER BY added_at, id`)
    .all<AccountRow>();
  return results;
}

export function upsertAccount(db: D1Database, a: { id: string; name?: string | null; enabled?: boolean; detectedPlan?: string | null }, now = new Date()): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO accounts (id, name, enabled, detected_plan, added_at) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(id) DO UPDATE SET name = COALESCE(excluded.name, accounts.name),
         enabled = CASE WHEN ?6 THEN excluded.enabled ELSE accounts.enabled END,
         detected_plan = COALESCE(excluded.detected_plan, accounts.detected_plan)`,
    )
    .bind(a.id, a.name ?? null, a.enabled === false ? 0 : 1, a.detectedPlan ?? null, now.toISOString(), a.enabled === undefined ? 0 : 1);
}

/** Switches off every account not in `ids`, by the table as it is when the batch runs, so the last of two overlapping saves wins. */
export const disableOtherAccounts = (db: D1Database, ids: string[]): D1PreparedStatement =>
  db.prepare('UPDATE accounts SET enabled = 0 WHERE enabled = 1 AND id NOT IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(ids));

/** Accounts pinned with CF_ACCOUNT_ID (comma-separated), or null when not pinned. */
export function pinnedAccounts(envValue?: string): string[] | null {
  const ids = (envValue ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return ids.length ? ids : null;
}

/**
 * Plan in effect for one account: the per-account config wins, then the global config, then the
 * plan detected from billing, then the PLAN var.
 */
export function planFrom(config: Config, detected: string | null | undefined, envPlan?: string, account?: string): 'free' | 'paid' {
  const own = account ? config.accounts[account]?.plan : undefined;
  if (own && own !== 'auto') return own;
  if (config.plan !== 'auto') return config.plan;
  const p = detected ?? envPlan;
  return p === 'paid' ? 'paid' : 'free';
}

export function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Adds to today's usage counters for the Self-cost panel. */
export function recordUsage(
  db: D1Database, now: Date,
  u: { cronRuns?: number; apiRequests?: number; subrequests?: number; rowsRead?: number; rowsWritten?: number },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO usage_daily (day, cron_runs, api_requests, subrequests, rows_read, rows_written) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(day) DO UPDATE SET cron_runs = cron_runs + ?2, api_requests = api_requests + ?3,
         subrequests = subrequests + ?4, rows_read = rows_read + ?5, rows_written = rows_written + ?6`,
    )
    .bind(utcDay(now), u.cronRuns ?? 0, u.apiRequests ?? 0, u.subrequests ?? 0, u.rowsRead ?? 0, u.rowsWritten ?? 0);
}
