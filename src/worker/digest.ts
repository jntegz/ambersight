// The digest e-mail and the client report: one summary per account with open findings, free
// limit headroom, biggest movers, the estimated bill, deploys and fleet changes. Everything for
// every account comes from one D1 batch, which D1 counts as a single query.
// SPDX-License-Identifier: AGPL-3.0-only

import { groupsFor, inScope, type Config } from '../shared/config';
import { CHECK_TITLES, checkOf, quoted, SAFE_NAME } from '../shared/findings';
import { FREE_DAILY, type QuotaMetric, type StorageKind } from '../shared/limits';
import type { Finding } from '../shared/types';
import { estimate, monthUsage, perBilledPeriod } from './cost';
import { isoHour, planFrom, setSettings, utcMidnight } from './db';
import type { Env } from './env';
import { dayOf } from './history';
import { esc, findingHtml, findingText, FONT, n, type Row } from './notify';
import { activeAccounts } from './scheduler';

const DAY = 86_400_000;
const MAX_ROWS = 25;
const DO_MISSING = 'Some or all Durable Object duration could not be read, so the real bill is higher.';

export interface AccountDigest {
  id: string;
  label: string;
  plan: 'free' | 'paid';
  rows: Row[];
  requests: number;
  errors: number;
  added: string[];
  removed: string[];
  deploys: { script: string; created_on: string; author: string | null }[];
  /** Highest daily share of each free limit in the period, Free plan only, largest first. */
  headroom: { label: string; peak: number }[];
  /** Workers whose requests changed most against the period before. */
  movers: { name: string; now: number; before: number }[];
  cost: { monthToDate: number; forecast: number; /** Durable Object duration could not be read in full: see CostEstimate. */ doDurationMissing?: boolean } | null;
  cfAlerts: number;
  /** Housekeeping (info) findings open now, and resolved during the period. */
  housekeeping: { open: number; resolved: number };
  /** Worker name -> Cloudflare tags, for per-group digests. */
  tags: Map<string, string[]>;
}

/** Digest data for the given accounts (all watched accounts when omitted), over the last `days`. */
export async function digestData(env: Env, now: Date, config: Config, days: number, only?: string[]): Promise<AccountDigest[]> {
  const db = env.DB;
  const since = new Date(now.getTime() - days * DAY);
  const before = new Date(since.getTime() - days * DAY);
  // Hourly rows end at retentionDays; the daily totals go on. Traffic is read by the hour as far back
  // as that covers a whole period, else from the first whole day still kept, and by the day before that.
  const edge = new Date(now.getTime() - config.retentionDays * DAY);
  const kept = new Date(utcMidnight(edge).getTime() + DAY);
  const hourlyFrom = edge <= before ? before : edge <= since && since < kept ? since : kept;
  const monthStart = isoHour(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)));
  const sevs = (['critical', 'warning', 'info'] as const).filter((s) => config.alerts[s].digest);
  const accounts = (await activeAccounts(env, now)).filter((a) => !only || only.includes(a.id));
  // Installs from before multi-account support may have findings under "" until the first scan.
  const ids = JSON.stringify(accounts.length ? accounts.map((a) => a.id) : ['']);
  const [findings, events, deploys, workers, quota, traffic, month, storage, alerts, hk, gaps, firstDays] = await db.batch([
    db.prepare(
      `SELECT id, account, script, severity, module, code, message, action, evidence FROM findings
       WHERE status = 'open' AND account IN (SELECT value FROM json_each(?1)) AND severity IN (SELECT value FROM json_each(?2))
       ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, first_seen DESC LIMIT 500`,
    ).bind(ids, JSON.stringify(sevs)),
    db.prepare(`SELECT account, kind, script FROM fleet_events WHERE at >= ?2 AND kind IN ('added','removed') AND account IN (SELECT value FROM json_each(?1)) ORDER BY at`).bind(ids, since.toISOString()),
    db.prepare(`SELECT account, script, created_on, author FROM deployments WHERE created_on >= ?2 AND account IN (SELECT value FROM json_each(?1)) ORDER BY created_on DESC LIMIT 200`).bind(ids, since.toISOString()),
    db.prepare(`SELECT account, name, tags FROM workers WHERE account IN (SELECT value FROM json_each(?1))`).bind(ids),
    db.prepare(
      `SELECT account, metric, substr(hour, 1, 10) AS day, SUM(value) AS v FROM quota_hourly
       WHERE hour >= ?2 AND account IN (SELECT value FROM json_each(?1)) GROUP BY account, metric, day`,
    ).bind(ids, isoHour(utcMidnight(since))),
    // Requests and errors per Worker, for the totals and the movers. A later day without any hourly
    // row is read from the daily totals too: retentionDays may have been raised since it was pruned.
    db.prepare(
      `SELECT account, script, SUM(cur) AS now, SUM(err) AS errors, SUM(prev) AS before FROM (
         SELECT account, script, CASE WHEN hour >= ?2 THEN requests ELSE 0 END AS cur, CASE WHEN hour >= ?2 THEN errors ELSE 0 END AS err,
           CASE WHEN hour < ?2 THEN requests ELSE 0 END AS prev
         FROM metrics_hourly WHERE hour >= ?3 AND account IN (SELECT value FROM json_each(?1))
         UNION ALL
         SELECT account, script, CASE WHEN day >= ?4 THEN requests ELSE 0 END, CASE WHEN day >= ?4 THEN errors ELSE 0 END,
           CASE WHEN day < ?4 THEN requests ELSE 0 END
         FROM metrics_daily d WHERE day >= ?5 AND account IN (SELECT value FROM json_each(?1)) AND (day < ?6 OR NOT EXISTS (
           SELECT 1 FROM metrics_hourly h WHERE h.account = d.account AND h.hour >= d.day || 'T00' AND h.hour <= d.day || 'T24'))
       ) GROUP BY account, script`,
    ).bind(ids, isoHour(since), isoHour(hourlyFrom), dayOf(since), dayOf(before), dayOf(hourlyFrom)),
    db.prepare(
      `SELECT account, metric, SUM(value) AS v, MIN(hour) AS first FROM quota_hourly
       WHERE hour >= ?2 AND account IN (SELECT value FROM json_each(?1)) GROUP BY account, metric, ${perBilledPeriod('substr(hour, 1, 10)')}`,
    ).bind(ids, monthStart),
    db.prepare(`SELECT account, kind, SUM(bytes) AS bytes FROM storage_sizes WHERE account IN (SELECT value FROM json_each(?1)) GROUP BY account, kind`).bind(ids),
    db.prepare(`SELECT account, COUNT(*) AS n FROM cf_alerts WHERE sent >= ?2 AND account IN (SELECT value FROM json_each(?1)) GROUP BY account`).bind(ids, since.toISOString()),
    db.prepare(
      `SELECT account, SUM(status = 'open') AS open, SUM(status = 'resolved' AND last_seen >= ?2) AS resolved FROM findings
       WHERE severity = 'info' AND account IN (SELECT value FROM json_each(?1)) GROUP BY account`,
    ).bind(ids, since.toISOString()),
    db.prepare(`SELECT account FROM account_state WHERE key = 'do_usage_missing' AND value = '1' AND account IN (SELECT value FROM json_each(?1))`).bind(ids),
    db.prepare(`SELECT account, MIN(day) AS first FROM metrics_daily WHERE account IN (SELECT value FROM json_each(?1)) GROUP BY account`).bind(ids),
  ]);
  const by = <T extends { account: string }>(rows: unknown[]) => {
    const m = new Map<string, T[]>();
    for (const r of rows as T[]) m.set(r.account, [...(m.get(r.account) ?? []), r]);
    return m;
  };
  const F = by<Row & { account: string }>(findings.results);
  const E = by<{ account: string; kind: string; script: string }>(events.results);
  const D = by<{ account: string; script: string; created_on: string; author: string | null }>(deploys.results);
  const W = by<{ account: string; name: string; tags: string | null }>(workers.results);
  const Q = by<{ account: string; metric: QuotaMetric; day: string; v: number }>(quota.results);
  const T = by<{ account: string; script: string; now: number; errors: number; before: number }>(traffic.results);
  const MT = by<{ account: string; metric: QuotaMetric; v: number; first: string }>(month.results);
  const S = by<{ account: string; kind: StorageKind; bytes: number }>(storage.results);
  const A = new Map((alerts.results as { account: string; n: number }[]).map((r) => [r.account, r.n]));
  const HK = new Map((hk.results as { account: string; open: number | null; resolved: number | null }[]).map((r) => [r.account, { open: r.open ?? 0, resolved: r.resolved ?? 0 }]));
  const FD = new Map((firstDays.results as { account: string; first: string }[]).map((r) => [r.account, r.first]));
  const list = accounts.length ? accounts : [{ id: '', name: null, detected_plan: null }];
  return list.map((a) => {
    const plan = planFrom(config, a.detected_plan, env.PLAN, a.id);
    const tags = new Map((W.get(a.id) ?? []).map((w) => [w.name, w.tags ? (JSON.parse(w.tags) as string[]) : []]));
    const visible = (script: string) => script === '*' || inScope(config, script, groupsFor(config, script, tags.get(script) ?? []));
    const peaks = new Map<QuotaMetric, number>();
    for (const r of Q.get(a.id) ?? []) peaks.set(r.metric, Math.max(peaks.get(r.metric) ?? 0, r.v));
    const headroom = plan === 'free'
      ? FREE_DAILY.filter((q) => peaks.has(q.metric)).map((q) => ({ label: q.label, peak: peaks.get(q.metric)! / q.limit })).filter((h) => h.peak >= 0.2).sort((x, y) => y.peak - x.peak)
      : [];
    // An earlier period that the history covers only in part would make steady traffic look like a rise.
    const first = FD.get(a.id);
    const byWorker = T.get(a.id) ?? [];
    const moved = (first && first > dayOf(before) ? [] : byWorker)
      .filter((m) => visible(m.script) && Math.max(m.now, m.before) >= 1_000 && m.before > 0)
      .map((m) => ({ name: m.script, now: m.now, before: m.before }))
      .filter((m) => m.now >= m.before * 2 || m.now <= m.before / 2)
      .sort((x, y) => Math.abs(Math.log(y.now / y.before)) - Math.abs(Math.log(x.now / x.before)))
      .slice(0, 5);
    let cost: AccountDigest['cost'] = null;
    if (plan === 'paid' && config.modules.cost) {
      const mt = MT.get(a.id) ?? [];
      const e = estimate(now, monthUsage(mt), Object.fromEntries((S.get(a.id) ?? []).map((r) => [r.kind, r.bytes])), [], mt.reduce<string | null>((m, r) => (!m || r.first < m ? r.first : m), null));
      cost = { monthToDate: e.monthToDate, forecast: e.forecast, ...((gaps.results as { account: string }[]).some((r) => r.account === a.id) ? { doDurationMissing: true } : {}) };
    }
    const ev = E.get(a.id) ?? [];
    return {
      id: a.id,
      label: config.accounts[a.id]?.label ?? a.name ?? a.id,
      plan,
      rows: (F.get(a.id) ?? []).filter((r) => visible(r.script)),
      requests: byWorker.reduce((sum, r) => sum + r.now, 0),
      errors: byWorker.reduce((sum, r) => sum + r.errors, 0),
      added: ev.filter((e) => e.kind === 'added').map((e) => e.script),
      removed: ev.filter((e) => e.kind === 'removed').map((e) => e.script),
      deploys: (D.get(a.id) ?? []).filter((d) => visible(d.script)),
      headroom,
      movers: moved,
      cost,
      cfAlerts: A.get(a.id) ?? 0,
      housekeeping: HK.get(a.id) ?? { open: 0, resolved: 0 },
      tags,
    };
  });
}

/** "3 Workers need attention", over the rows of one or more accounts. */
export function subjectFor(rows: Row[]): string {
  const workers = new Set(rows.filter((r) => r.script !== '*').map((r) => `${r.account ?? ''}|${r.script}`)).size;
  const k = workers || rows.length;
  return rows.length ? `${k} ${k === 1 ? 'Worker needs' : 'Workers need'} attention` : 'All Workers look healthy';
}

const usd = (x: number) => `$${x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pctText = (x: number) => `${Math.round(x * 100)}%`;
const ratio = (now: number, before: number) => (now >= before ? `${(now / before).toFixed(1)}x up` : `${(before / Math.max(1, now)).toFixed(1)}x down`);

/**
 * HTML and text for a digest or a report. `periodLabel` is "This week", "Today" or "Last 30 days".
 * With several accounts, each gets its own section. Names from Cloudflare appear quoted. Deploy
 * authors are shown only with `authors`, which the operators' digest sets: client digests and
 * reports go to people outside the team and leave them out.
 */
export function renderDigest(
  title: string, intro: string, digests: AccountDigest[],
  opts: { periodLabel: string; summary?: string | null; report?: boolean; authors?: boolean },
): { html: string; text: string } {
  const multi = digests.length > 1;
  const H = (h: string) => `<tr><td style="font:600 15px/22px ${FONT};color:#2B211B;padding-top:20px">${h}</td></tr>`;
  const P = (body: string) => `<tr><td style="font:400 14px/22px ${FONT};color:#2B211B">${body}</td></tr>`;
  const html: string[] = [];
  const text: string[] = [title, intro, ''];
  if (opts.summary) {
    html.push(`<tr><td style="font:400 15px/23px ${FONT};color:#2B211B;background:#FBF1E6;border-radius:10px;padding:14px 16px">${esc(opts.summary)}<div style="font:400 12px/18px ${FONT};color:#6E6259;padding-top:6px">Summary written by Workers AI. The findings below are the record.</div></td></tr>`);
    text.push(opts.summary, '(Summary written by Workers AI. The findings below are the record.)', '');
  }
  for (const d of digests) {
    if (multi) {
      html.push(`<tr><td style="font:600 18px/26px ${FONT};color:#2B211B;padding-top:28px;border-bottom:2px solid #EADFD5">${esc(quoted(d.label))}</td></tr>`);
      text.push(`== ${quoted(d.label)} ==`);
    }
    const rows = d.rows.slice(0, MAX_ROWS);
    // The section heading names the account, so the rows do not repeat it.
    const own = rows.map((r) => ({ ...r, account: undefined }));
    html.push(...own.map(findingHtml));
    if (!rows.length) html.push(P('No open findings.'));
    if (d.rows.length > rows.length) html.push(P(`<span style="color:#6E6259">And ${n(d.rows.length - rows.length)} more in the dashboard.</span>`));
    text.push(...(own.length ? own.map(findingText) : ['No open findings.']));

    html.push(H(opts.periodLabel), P(`${n(d.requests)} requests · ${n(d.errors)} errors${d.cfAlerts ? ` · ${n(d.cfAlerts)} Cloudflare notification${d.cfAlerts === 1 ? '' : 's'}` : ''}`));
    text.push('', `${opts.periodLabel}: ${n(d.requests)} requests, ${n(d.errors)} errors`);
    if (d.cost) {
      html.push(H('Estimated bill'), P(`${usd(d.cost.monthToDate)} so far this month, about ${usd(d.cost.forecast)} by month end at list prices.${d.cost.doDurationMissing ? ` ${DO_MISSING}` : ''}`));
      text.push(`Estimated bill: ${usd(d.cost.monthToDate)} so far, about ${usd(d.cost.forecast)} by month end${d.cost.doDurationMissing ? `. ${DO_MISSING}` : ''}`);
    }
    if (d.headroom.length) {
      html.push(H('Free plan limits, busiest day'), P(d.headroom.map((h) => `${esc(h.label)}: <strong>${pctText(h.peak)}</strong>`).join('<br>')));
      text.push('Free plan limits, busiest day:', ...d.headroom.map((h) => `  ${h.label}: ${pctText(h.peak)}`));
    }
    if (d.movers.length) {
      html.push(H('Biggest changes in traffic'), P(d.movers.map((m) => `${esc(quoted(m.name))}: ${n(m.now)} requests, ${ratio(m.now, m.before)}`).join('<br>')));
      text.push('Biggest changes in traffic:', ...d.movers.map((m) => `  ${quoted(m.name)}: ${n(m.now)} requests, ${ratio(m.now, m.before)}`));
    }
    if (d.housekeeping.open || d.housekeeping.resolved) {
      const hk = `${n(d.housekeeping.open)} open, ${n(d.housekeeping.resolved)} resolved in this period`;
      html.push(H('Housekeeping'), P(`${hk}. Unused storage, idle Workers and other tidy-ups, with cleanup commands in the dashboard.`));
      text.push(`Housekeeping: ${hk}`);
    }
    if (d.added.length || d.removed.length) {
      html.push(H('Fleet changes'), P([...d.added.map((s) => `+ ${esc(quoted(s))}`), ...d.removed.map((s) => `− ${esc(quoted(s))}`)].join('<br>')));
      text.push(...d.added.map((s) => `+ ${quoted(s)}`), ...d.removed.map((s) => `- ${quoted(s)}`));
    }
    if (d.deploys.length) {
      html.push(H(`Deploys (${d.deploys.length})`), P(d.deploys.slice(0, 15).map((x) => `${esc(x.created_on.slice(0, 16).replace('T', ' '))} UTC · ${esc(quoted(x.script))}${opts.authors && x.author ? ` · ${esc(x.author)}` : ''}`).join('<br>')));
      text.push(`Deploys: ${d.deploys.length}`);
    }
    text.push('');
  }
  const foot = opts.report
    ? 'Prepared by Ambersight, a read-only monitor running in this Cloudflare account. Costs are estimates at list prices.'
    : 'Sent by your Ambersight Worker. Read-only, running in your own Cloudflare account.';
  const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
    <style>@media print { body { padding: 0 !important; } @page { margin: 16mm; } }</style></head>
    <body style="margin:0;background:#FFFCF8;padding:24px">
    <table role="presentation" width="100%" style="max-width:640px;margin:0 auto;border-collapse:collapse">
    <tr><td style="font:600 20px/28px ${FONT};color:#2B211B;padding-bottom:4px">${esc(title)}</td></tr>
    <tr><td style="font:400 14px/20px ${FONT};color:#6E6259;padding-bottom:12px">${esc(intro)}</td></tr>
    ${html.join('')}
    <tr><td style="font:400 12px/18px ${FONT};color:#6E6259;padding-top:16px">${foot}</td></tr>
    </table></body></html>`;
  return { html: page, text: text.join('\n') };
}

/**
 * What the AI summary is told: one line per check and severity, with the check's fixed title, how
 * many findings it has and which Workers. No finding text goes in, so neither a person's name nor
 * a sentence someone wrote into a resource name or the audit log reaches the model.
 */
export function aiFacts(digests: AccountDigest[]): string[] {
  const groups = new Map<string, { severity: string; title: string; count: number; workers: Set<string> }>();
  for (const r of digests.flatMap((d) => d.rows)) {
    const check = r.module && r.code ? checkOf({ module: r.module as Finding['module'], code: r.code }) : 'other';
    const key = `${r.severity}|${check}`;
    const g = groups.get(key) ?? { severity: r.severity, title: CHECK_TITLES[check] ?? check, count: 0, workers: new Set<string>() };
    g.count++;
    if (SAFE_NAME.test(r.script)) g.workers.add(r.script);
    groups.set(key, g);
  }
  const rank = (s: string) => (s === 'critical' ? 0 : s === 'warning' ? 1 : 2);
  return [...groups.values()]
    .sort((a, b) => rank(a.severity) - rank(b.severity) || b.count - a.count)
    .slice(0, 40)
    .map((g) => {
      const names = [...g.workers];
      const shown = names.length ? `; Workers: ${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''}` : '';
      return `${g.severity}: ${g.title}; ${g.count} ${g.count === 1 ? 'finding' : 'findings'}${shown}`;
    });
}

/**
 * A few plain sentences on what to fix first, from Workers AI (optional AI binding). The model gets
 * only `aiFacts`, and Workers AI runs inside Cloudflare. Any failure skips the summary, never the
 * digest, and is noted for Settings as one of a few fixed sentences: Cloudflare's own text is not kept.
 */
export async function aiSummary(env: Env, config: Config, digests: AccountDigest[]): Promise<string | null> {
  if (!config.digest.aiSummary || !env.AI) return null;
  const rows = aiFacts(digests);
  if (!rows.length) {
    await noteAiProblem(env, config, '');
    return null;
  }
  try {
    const out = (await env.AI.run(config.digest.aiModel, {
      max_tokens: 220,
      messages: [
        { role: 'system', content: 'You summarise monitoring results for a busy developer. Each line gives a severity, a check, how many findings it raised and the Workers affected. Write 2 to 4 short plain sentences: what is most urgent and what to look at first. No lists, no markdown, no greetings, no em dashes. Do not invent facts that are not in the lines.' },
        { role: 'user', content: rows.join('\n') },
      ],
    })) as AiAnswer;
    // Older models answer { response }, newer ones in the chat completions form.
    const said = out?.response ?? out?.choices?.[0]?.message?.content;
    const text = (typeof said === 'string' ? said : '').replace(/\s+/g, ' ').replace(/—/g, ',').trim();
    await noteAiProblem(env, config, text ? '' : 'The model returned no text. Choose another one.');
    return text ? text.slice(0, 800) : null;
  } catch (e) {
    await noteAiProblem(env, config, aiProblem(String((e as Error)?.message ?? e)));
    return null;
  }
}

type AiAnswer = { response?: unknown; choices?: { message?: { content?: unknown } }[] } | null;

/** Settings key: why the last summary failed, as { model, reason }. */
const AI_PROBLEM = 'ai_summary_problem';

/** Cloudflare's codes and wording (workers-ai/platform/errors). The quota message names Workers Paid too, so it is first. */
function aiProblem(message: string): string {
  if (/\b(3036|4006)\b|daily free allocation/i.test(message)) return 'The free daily allocation of Workers AI was used up. It starts again at 00:00 UTC.';
  if (/\b5028\b|was deprecated on/i.test(message)) return 'Cloudflare has retired this model. Choose another one.';
  if (/\b5035\b|requires a workers paid plan/i.test(message)) return 'This model needs Workers Paid. Choose another one.';
  if (/\b(5007|3042)\b|no such model/i.test(message)) return 'Workers AI does not know this model. Check its ID.';
  if (/\b(5016|5018|3041)\b/.test(message)) return 'This account may not use this model. Choose another one.';
  return 'Workers AI did not answer. The next digest tries again.';
}

async function noteAiProblem(env: Env, config: Config, reason: string): Promise<void> {
  // An unchanged value writes nothing.
  await setSettings(env.DB, { [AI_PROBLEM]: reason ? JSON.stringify({ model: config.digest.aiModel, reason }) : '' }).run().catch(() => {});
}

/** Why the last digest has no summary, while the summary is on and the same model is still chosen. */
export function aiSummaryProblem(settings: Record<string, string>, config: Config): string | null {
  if (!config.digest.aiSummary || !settings[AI_PROBLEM]) return null;
  try {
    const p = JSON.parse(settings[AI_PROBLEM]) as { model?: unknown; reason?: unknown };
    return p.model === config.digest.aiModel && typeof p.reason === 'string' ? p.reason : null;
  } catch {
    return null;
  }
}
