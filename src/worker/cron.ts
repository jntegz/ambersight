// Minimal five-field cron matcher, enough to count expected runs in a window. UTC, like Cron Triggers.
// Supports *, numbers, names, ranges (a-b), lists (a,b) and steps (*/n, a-b/n), and in the day fields
// L (last), W (the weekday nearest to a date) and # (the nth weekday of the month).
// Weekdays are numbered as Cloudflare does, 1 = Sunday to 7 = Saturday, not 0 to 6 as in Unix cron:
// https://developers.cloudflare.com/workers/configuration/cron-triggers/
// SPDX-License-Identifier: AGPL-3.0-only

type FieldSet = Set<number>;
/** A day that depends on the month it is in, such as "the last Friday". */
type DayRule = (d: Date) => boolean;

const RANGES: [number, number][] = [
  [0, 59], // minute
  [0, 23], // hour
  [1, 31], // day of month
  [1, 12], // month
  [1, 7], // day of week (1 = Sunday)
];

const NAMES: Record<string, number> = {
  sun: 1, mon: 2, tue: 3, wed: 4, thu: 5, fri: 6, sat: 7,
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const weekdayOf = (d: Date) => d.getUTCDay() + 1;
const daysInMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();

function parseValue(v: string): number {
  const n = NAMES[v.toLowerCase()] ?? Number(v);
  if (!Number.isInteger(n)) throw new Error(`Bad cron value: ${v}`);
  return n;
}

function valueIn(v: string, [min, max]: [number, number], part: string): number {
  const n = parseValue(v);
  if (n < min || n > max) throw new Error(`Cron value out of range: ${part}`);
  return n;
}

function parseField(parts: string[], [min, max]: [number, number]): FieldSet {
  const out: FieldSet = new Set();
  for (const part of parts) {
    const [rangePart, stepPart] = part.split('/');
    const step = stepPart ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step < 1) throw new Error(`Bad cron step: ${part}`);
    let lo = min;
    let hi = max;
    if (rangePart !== '*') {
      const [a, b] = rangePart.split('-');
      lo = parseValue(a);
      hi = b !== undefined ? parseValue(b) : stepPart ? max : lo;
    }
    // Bound the loop: a stored expression like "0-1000000000 * * * *" must not stall every scan.
    if (lo < min || hi > max) throw new Error(`Cron value out of range: ${part}`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/** The weekday (Monday to Friday) nearest to `day`, without leaving the month. */
function nearestWeekday(d: Date, day: number): number {
  const last = daysInMonth(d);
  const weekday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), day)).getUTCDay();
  if (weekday === 6) return day > 1 ? day - 1 : day + 2;
  if (weekday === 0) return day < last ? day + 1 : day - 2;
  return day;
}

/** L, LW and 15W in the day-of-month field. Null for anything else. */
function dayOfMonthRule(part: string): DayRule | null {
  if (/^L$/i.test(part)) return (d) => d.getUTCDate() === daysInMonth(d);
  if (/^LW$/i.test(part)) return (d) => d.getUTCDate() === nearestWeekday(d, daysInMonth(d));
  const near = /^(\d+)W$/i.exec(part);
  if (!near) return null;
  const day = valueIn(near[1], RANGES[2], part);
  return (d) => day <= daysInMonth(d) && d.getUTCDate() === nearestWeekday(d, day);
}

/** friL (the last Friday) and mon#2 (the second Monday) in the day-of-week field. Null for anything else. */
function weekdayRule(part: string): DayRule | null {
  const last = /^(\w+)L$/i.exec(part);
  if (last) {
    const weekday = valueIn(last[1], RANGES[4], part);
    return (d) => weekdayOf(d) === weekday && d.getUTCDate() + 7 > daysInMonth(d);
  }
  const nth = /^(\w+)#(\d+)$/.exec(part);
  if (!nth) return null;
  const weekday = valueIn(nth[1], RANGES[4], part);
  const n = valueIn(nth[2], [1, 5], part);
  return (d) => weekdayOf(d) === weekday && Math.ceil(d.getUTCDate() / 7) === n;
}

function parseDays(field: string, range: [number, number], ruleOf: (part: string) => DayRule | null): { set: FieldSet; rules: DayRule[] } {
  const rules: DayRule[] = [];
  const plain: string[] = [];
  for (const part of field.split(',')) {
    const rule = ruleOf(part);
    if (rule) rules.push(rule);
    else plain.push(part);
  }
  return { set: parseField(plain, range), rules };
}

export interface CronSpec {
  minutes: FieldSet;
  hours: FieldSet;
  days: FieldSet;
  dayRules: DayRule[];
  months: FieldSet;
  weekdays: FieldSet;
  weekdayRules: DayRule[];
  dayRestricted: boolean;
  weekdayRestricted: boolean;
}

export function parseCron(expr: string): CronSpec {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error(`Expected 5 cron fields: ${expr}`);
  const days = parseDays(fields[2], RANGES[2], dayOfMonthRule);
  const weekdays = parseDays(fields[4], RANGES[4], weekdayRule);
  return {
    minutes: parseField(fields[0].split(','), RANGES[0]),
    hours: parseField(fields[1].split(','), RANGES[1]),
    days: days.set,
    dayRules: days.rules,
    months: parseField(fields[3].split(','), RANGES[3]),
    weekdays: weekdays.set,
    weekdayRules: weekdays.rules,
    dayRestricted: fields[2] !== '*',
    weekdayRestricted: fields[4] !== '*',
  };
}

function matchesDay(spec: CronSpec, d: Date): boolean {
  if (!spec.months.has(d.getUTCMonth() + 1)) return false;
  const dom = spec.days.has(d.getUTCDate()) || spec.dayRules.some((rule) => rule(d));
  const dow = spec.weekdays.has(weekdayOf(d)) || spec.weekdayRules.some((rule) => rule(d));
  // Standard cron: if both day fields are restricted, either may match.
  if (spec.dayRestricted && spec.weekdayRestricted) return dom || dow;
  return dom && dow;
}

export function matches(spec: CronSpec, d: Date): boolean {
  return spec.minutes.has(d.getUTCMinutes()) && spec.hours.has(d.getUTCHours()) && matchesDay(spec, d);
}

/** True when an hour or more lies between any two runs. Cloudflare gives such a schedule more CPU time. */
export function hourlyAtMost(expr: string): boolean {
  try {
    return parseCron(expr).minutes.size <= 1;
  } catch {
    return false; // unsupported expression: assume the lower limit
  }
}

/** True when it runs in every hour of every day, so that no hour stands out as the one it is due in. */
export function runsEveryHour(expr: string): boolean {
  try {
    const spec = parseCron(expr);
    return spec.hours.size === 24 && spec.months.size === 12 && !spec.dayRestricted && !spec.weekdayRestricted;
  } catch {
    return false;
  }
}

/**
 * Number of times the expression fires in [from, to). Minute resolution, but cheap:
 * whole hours are checked once and add the number of matching minutes, so a 24-hour
 * window costs about 24 checks instead of 1,440 (Free plan cron runs get 10 ms of CPU).
 */
export function countRuns(expr: string, from: Date, to: Date): number {
  const spec = parseCron(expr);
  const HOUR = 3_600_000;
  let count = 0;
  let t = Math.ceil(from.getTime() / 60_000) * 60_000;
  const end = to.getTime();
  while (t < end) {
    const d = new Date(t);
    if (d.getUTCMinutes() === 0 && t + HOUR <= end) {
      if (spec.hours.has(d.getUTCHours()) && matchesDay(spec, d)) count += spec.minutes.size;
      t += HOUR;
    } else {
      if (matches(spec, d)) count++;
      t += 60_000;
    }
  }
  return count;
}
