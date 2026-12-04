// Durable Object duration and rows, read so that a failed request leaves no hole in the month. Each of
// the two keeps the hour it was last read up to, and the next scan goes on from there, however many
// scans failed in between. The bill and its forecast add this up with usage that has no holes.
// SPDX-License-Identifier: AGPL-3.0-only

import { CfApiError, type CfClient, type QuotaRow } from './cf';
import { hourFloor, type Settings } from './db';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The first scan of an account also stores the 48 hours before it (scan.ts). */
const FIRST_SCAN_REACH = 48 * HOUR;
/** Hourly usage is kept a little longer than this. */
const MAX_REACH = 30 * DAY;
/** Scans that try a long window again before what is older than the usual one is given up. */
const LONG_TRIES = 3;

export interface DoUsageRead {
  rows: QuotaRow[];
  /** The earliest hour read; null when nothing was. Days that have their daily totals already need new ones. */
  readFrom: Date | null;
  /** Datasets to leave alone until the daily retry: the account refused them, so asking again is no use. */
  refused: ('do' | 'do-rows')[];
  /** Account state to store. */
  state: Settings;
}

/** An outage or a limit that the next scan may not meet, as opposed to a field or dataset the account lacks. */
export function isTransient(e: unknown): boolean {
  if (!(e instanceof CfApiError)) return true; // the request itself failed
  return e.status >= 500 || e.status === 429 || /time[d ]?\s?out|try again|temporar|internal|rate limit|too many requests|unavailable right now/i.test(e.message);
}

/** The account does not serve so long or so old a window, however often it is asked. */
const refusesWindow = (e: unknown) => e instanceof CfApiError && /range|too (?:large|long|old|far)|older than|retention|exceeds/i.test(e.message);

/**
 * `usualFrom` is where this scan reads the other usage from. `rowsRefused` leaves the row counters out.
 * Never throws: whatever could not be read is read again by a later scan.
 */
export async function readDoUsage(cf: Pick<CfClient, 'doUsage'>, now: Date, usualFrom: Date, settings: Settings, rowsRefused: boolean): Promise<DoUsageRead> {
  // Where this month's other usage starts. Reading further back would stretch the forecast's days.
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const tracked = settings.first_metrics_at ? hourFloor(new Date(settings.first_metrics_at)).getTime() - FIRST_SCAN_REACH : usualFrom.getTime();
  const start = Math.max(monthStart, tracked);
  const cursor = (stored: string | undefined) =>
    new Date(Math.min(usualFrom.getTime(), Math.max(stored ? Date.parse(stored) : start, hourFloor(now).getTime() - MAX_REACH)));
  const from = { duration: cursor(settings.do_usage_next), rows: cursor(settings.do_rows_next) };
  // The current hour is read again next time, when it is complete.
  const upTo = hourFloor(now).toISOString();

  /** The whole window, or after a failure at least the usual one, so that today's limits stay watched. */
  const attempt = async (since: Date, rows: boolean): Promise<{ rows: QuotaRow[]; from: Date; longError: unknown }> => {
    try {
      return { rows: await cf.doUsage(since, now, rows), from: since, longError: null };
    } catch (e) {
      if (since >= usualFrom) throw e;
      return { rows: await cf.doUsage(usualFrom, now, rows), from: usualFrom, longError: e };
    }
  };

  const refused: DoUsageRead['refused'] = [];
  const state: Settings = { do_usage_next: from.duration.toISOString(), do_rows_next: from.rows.toISOString() };
  let read: Awaited<ReturnType<typeof attempt>>;
  let withRows = !rowsRefused;
  try {
    if (!withRows) read = await attempt(from.duration, false);
    else {
      try {
        read = await attempt(new Date(Math.min(from.duration.getTime(), from.rows.getTime())), true);
      } catch (e) {
        withRows = false;
        read = await attempt(from.duration, false);
        // Duration came through, so the row counters were the problem.
        if (!isTransient(e)) refused.push('do-rows');
      }
    }
  } catch (e) {
    if (!isTransient(e)) refused.push('do');
    return { rows: [], readFrom: null, refused, state: { ...state, do_usage_missing: '1' } };
  }

  const tries = read.longError ? Number(settings.do_usage_tries || 0) + 1 : 0;
  const givenUp = Boolean(read.longError) && (refusesWindow(read.longError) || tries >= LONG_TRIES);
  const caughtUp = !read.longError || givenUp;
  // The long window may have been for the row counters alone.
  const durationBehind = from.duration < usualFrom;
  // From here on there is no hole, but what lies before may be missing this month.
  const partial = givenUp && durationBehind ? usualFrom.toISOString() : (settings.do_usage_partial ?? '');
  if (caughtUp || !durationBehind) state.do_usage_next = upTo;
  if (withRows && (caughtUp || from.rows >= usualFrom)) state.do_rows_next = upTo;
  return {
    rows: read.rows,
    readFrom: read.from,
    refused,
    state: {
      ...state,
      do_usage_tries: caughtUp ? '0' : String(tries),
      do_usage_partial: partial,
      do_usage_missing: (!caughtUp && durationBehind) || (partial && Date.parse(partial) > start) ? '1' : '',
    },
  };
}
