// Which usage hours to believe. Cloudflare answers some queries on its adaptive datasets from a sample,
// and scales it up: an hour with 57 reads comes back as 100, as 1,000, or not at all. The answer says
// so in `sampleInterval`, the number of records each counted one stands for (1 = every record).
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The hours of one kind that were stored from a sample: how many records each counted one stood for,
 * and 1 when the next scan asks for the hour again. An hour that is not in here is exact. One with an
 * interval of 1 was read right after it ended, when Cloudflare may not have counted all of it yet.
 */
export type RoughHours = Record<string, [interval: number, again: 0 | 1]>;

/**
 * An answer counts as less exact than another when it is so by more than this factor. Hours read from
 * every record still come back with 1.07 or 1.38 now and then, and may hold rows that were added late.
 */
const MARGIN = 2;
const HOUR = 3_600_000;

/** The earliest of these hours that the next scan has to ask for again: those that may improve, or `all` of them. */
export function askAgainFrom(rough: RoughHours | undefined, all: boolean, notBefore: number): number {
  let first = Infinity;
  for (const [hour, [, again]] of Object.entries(rough ?? {})) {
    const t = Date.parse(hour);
    if ((again || all) && t >= notBefore && t < first) first = t;
  }
  return first;
}

/**
 * Compares an answer with what is stored, hour by hour. `intervals` has the highest interval of each
 * hour in the answer; an hour without rows is missing there, and in a rough answer that means nothing.
 * `worse` are the hours to leave as they are, and `rough` replaces what was remembered.
 */
export function judgeHours(
  intervals: Record<string, number>, from: Date, currentHour: Date, readUpTo: string | undefined, before: RoughHours = {}, notBefore = from,
): { worse: Set<string>; rough: RoughHours } {
  const worse = new Set<string>();
  const rough: RoughHours = {};
  const seen = Object.values(intervals);
  // Nothing to learn from an answer without rows. What is stored stays, and is asked for with the others once a day.
  if (!seen.length) {
    for (const [hour, [interval]] of Object.entries(before)) if (Date.parse(hour) >= notBefore.getTime()) rough[hour] = [interval, 0];
    return { worse, rough };
  }
  for (const [hour, known] of Object.entries(before)) if (Date.parse(hour) >= notBefore.getTime()) rough[hour] = known;
  const worst = seen.reduce((a, b) => Math.max(a, b), 1);
  const complete = readUpTo ? Date.parse(readUpTo) : 0;
  // The current hour is read again anyway once it is over.
  for (let t = Math.floor(from.getTime() / HOUR) * HOUR; t < currentHour.getTime(); t += HOUR) {
    const hour = `${new Date(t).toISOString().slice(0, 13)}:00:00Z`;
    const interval = intervals[hour] ?? (worst > MARGIN ? worst : 1);
    // An hour that was not over when it was last read is not known at all.
    const known = t < complete ? before[hour]?.[0] ?? 1 : Infinity;
    if (interval > known * MARGIN) {
      worse.add(hour);
      if (before[hour]) rough[hour] = [known, 0];
      else if (t >= complete - HOUR) rough[hour] = [1, 1];
    } else if (interval > MARGIN) {
      rough[hour] = [Math.round(interval * 10) / 10, interval * MARGIN <= known ? 1 : 0];
    } else {
      delete rough[hour];
    }
  }
  return { worse, rough };
}
