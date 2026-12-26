# Changelog

All notable changes to Ambersight. Each version here has a matching [GitHub release](https://github.com/jntegz/ambersight/releases), which is what the update notice in the dashboard reads.

## 1.1.7 (2026-12-26)

More accurate numbers and fewer false alarms, nine new checks for queues, spending limits and D1 indexes, and faster scans and pages. No migration and no new dependency.

### Upgrading

- **The estimated bill can change**, because it now follows how Cloudflare bills Durable Objects, Workers AI and logs. If you set a monthly budget, look at it once after the first scan.
- **R2 buckets in the EU jurisdiction show up for the first time.** Ambersight did not list them before. What it says about their use starts from this version, so a bucket is called unused after 30 days at the earliest.
- **The setup wizard is stricter about the token.** Every permission whose name does not end in *Read* now counts as one that can change something. A token made with the pre-filled link is not affected.
- The new spending limit checks need *Billing Read*, which the pre-filled link includes.

### New checks (104 in total)

- **Cloudflare's own spending limits**: `budget:spend-limit-workers` and `budget:spend-limit-durable-objects` warn at 80% and again at 90%, before Cloudflare stops every Worker or Durable Object in the account. Workers Paid only.
- **Queues**: messages waiting in a dead-letter queue (`usage:queue-dead-letter`), messages deleted after every retry failed (`usage:queue-messages-lost`), and a queue that fills faster than it is emptied (`usage:queue-backlog`).
- **D1 indexes**: `usage:d1-missing-index` shows the `CREATE INDEX` statement Cloudflare suggests and how many rows it would help with.
- **How many the plan allows**: `budget:workers-count` and `budget:d1-count`, before a deploy fails at the limit.
- **Previews on your own domain**: `exposure:domain-previews`, when previews of a Worker answer on a custom domain that Cloudflare Access does not cover.
- Three more redundant compatibility flags: `enable_request_signal`, `new_module_registry` and `temporal`.

### Fixed: numbers you can rely on

- **A failed or incomplete read no longer looks like "nothing there".** Ambersight keeps what it knew, does not close findings that depend on that read, and a later scan reads what is missing. An answer that reaches Cloudflare's limit of 10,000 rows is read in parts.
- **Usage that Cloudflare estimated from a sample no longer replaces exact numbers.** Cloudflare sometimes answers from a sample and scales it up, which could turn an hour with 57 operations into thousands, or into none. Such an hour is stored only when nothing better is known, and is asked for again.
- **An hour that had only just ended is read again**, because Cloudflare still adds late data to it. Totals could stay a little too low.
- **The estimated bill** rounds Durable Object usage up to the next million, as Cloudflare does, counts the free Workers AI allocation per day, adds the storage of logs, and knows the R2 price of 2027.
- Digests and reports over more days than the hourly history is kept have complete totals, and an earlier period that is only partly known is no longer compared with.

### Fixed: fewer false alarms

- **Missed cron runs.** Cloudflare's list of past runs changes between reads, and a run that was seen once could disappear again. It now stays counted. For a Worker that runs at least twice an hour, a single run that Cloudflare skipped is not reported.
- **Weekdays in cron expressions** are read as Cloudflare numbers them, `1` for Sunday to `7` for Saturday, and `L`, `W` and `#` work.
- **The CPU limit of a scheduled job** on Workers Paid is 15 minutes, not 30 seconds, when it runs at most once an hour and sets no limit of its own.
- **A runaway loop stays reported while it runs.** After some hours it used to become its own usual level, and the finding closed.
- **Unused storage.** Checking whether an R2 bucket exists, as every deploy does, or reading its settings or size no longer counts as using it. A bucket in a jurisdiction is told apart from another of the same name, also in the delete command.
- **DNS records that point at Pages** are compared with a project's real address, which can differ from its name.
- A Worker or resource that was hardly used this week is now covered by the burst checks, not only a new one.

### Fixed: dashboard and alerts

- **A failed refresh keeps what is on the page** and says how old it is, with a button to try again. A page shown from this browser's offline copy says so.
- **A scan you start goes on when you close the tab.** It used to stop halfway and turn other scans away for ten minutes.
- **Saving Settings from two tabs** no longer overwrites the newer change: the second one is told to reload.
- **After an update, a page that could not start stayed blank.** It now says why, with a link to reload.
- Outdated and vulnerable packages stay reported while the lockfile cannot be read, for example because `GITHUB_TOKEN` expired. All your repositories are offered in Settings, up to 1,000, not only the first 100.
- A webhook that never answers no longer holds up a scan, and changes that did not fit in one admin notice are named in the next.
- More accounts than Ambersight can watch are refused with a message instead of being left out.
- Charts no longer draw a line across hours without data, and lists of names are sorted the same way everywhere.

### Faster

- **Scans** read up to five things at a time and make about 6 database calls instead of 11.
- **The first page loads about half as much JavaScript.** Analytics, Packages, Settings, Setup and the Worker page load when you open them, and are still there offline.
- A long list of findings is drawn 100 at a time.
- If you are far from your database and cannot move it, you can run the Worker next to it: see [where the database runs](docs/configuration.md#where-the-database-runs).

### Security

- Security updates and improvements.

## 1.1.6 (2026-12-04)

Ask an AI assistant about your Workers, much faster pages, and three places where Ambersight no longer matched Cloudflare: Access set on a whole Worker, what Durable Objects cost, and the AI summary's model. No migration and no new dependency.

### Upgrading

- **If you use Cloudflare Access**, add *Access: Apps and Policies Read* to `CF_API_TOKEN` (**My Profile › API Tokens › Edit › Account**). It is optional. Without it Ambersight cannot see Access, and a Worker or preview you protected is still reported as public.
- **The estimated bill can go up** on an account with Durable Objects, because their duration and rows now count. If you set a monthly budget, it may be reached sooner.
- **If you use the Packages check**, look at the end of each finding: it now says which repository and folder it was read from. If that is not where you deploy the Worker from, correct the mapping in **Settings › npm Packages**.

### Ask an AI assistant (MCP)

- **Read-only MCP server** at `/api/mcp`, for Claude Code, Cursor and other assistants: which Worker needs attention and why, what changed before it broke, how close the limits are, what looks unused. Eight tools, each reading one route of the existing API.
- **It uses the read-only API tokens you already have**, with their accounts, expiry and person-linked setting. A token reads through it exactly what it reads from the API. A dashboard session does not work there.
- **It cannot change anything**, in Ambersight or in Cloudflare, and never calls the Cloudflare API.
- **Settings › Security** shows the command that connects Claude Code right after you create a token.
- **What the assistant reads goes to the company that runs it.** Nothing is sent unless you connect one. See [docs/mcp.md](docs/mcp.md) before you do.
- The protocol (`2026-07-28`, and the earlier ones with a handshake) is written out in one file.

### Faster pages

- **A page makes one to three trips to the database instead of up to eleven.** D1 runs in one place, and each trip there and back can take 0.2 seconds, so this is most of the waiting time for anyone far from it.
- **The first page asks for everything at once**, instead of waiting for the session, then the overview, then the page itself.
- **Going back to a page you already opened shows it at once**, while the current version loads. It is kept in the tab's memory only, and dropped when you sign out or change something.
- **Settings opens without waiting for Cloudflare.** The check of what your token can see runs next to it and fills in the account list and the detected plan.
- **The setup wizard checks where the database runs.** If it is far from you, it says how long each trip takes and how to use one in a closer region while it is still empty. It asks nothing new of Cloudflare and stores nothing about where you are. The install steps now start with choosing that region: see [where the database runs](docs/configuration.md#where-the-database-runs).
- Every answer to a signed-in browser says how long it waited for the database, in a `Server-Timing` header.

### Added

- **Copy findings** on a Worker's page and on the Findings page, and a copy icon on every finding: the check, the message, the fix and the evidence as text, to paste into an AI assistant or a ticket. People's names, the account and delete commands are left out.
- **Copy packages with their status**: all of one Worker's from its page, or what the filters show from the Packages page, with the advisories and fixed versions.
- Three checks for the Free plan's daily limits, 95 in total: `budget:free-daily-do-duration` (13,000 GB-seconds), `budget:free-daily-do-rows-read` (5 million) and `budget:free-daily-do-rows-written` (100,000).
- `GET /api/timeline` and `GET /api/findings` take `&worker=<name>` for one Worker's own entries, however busy the rest of the account is.
- The idle-loop finding for Durable Objects says that the time the objects stay active is billed on top of the requests.

### Fixed: in step with Cloudflare

- **Access set on a whole Worker, on previews or on all Workers is recognised.** Ambersight only knew Access applications for hostnames, so a Worker protected from its **Access** tab, as the README recommends, was reported as not behind Access, and preview findings stayed after you protected previews. Ambersight now reads the Access applications once a day even with the Access coverage check off, and all of them instead of the first page. What an application leaves open to everyone, through a Bypass policy or a public destination, counts as open and not as protected, and a list that could not be read for days is no longer relied on. A wildcard such as `*.example.com` now covers one level, as it does in Cloudflare. [How Access counts](docs/checks.md#exposure).
- **Durable Object duration and rows count** in the estimated bill, the forecast, the monthly budget and Analytics. The first scan reads them back to the start of the month, and after a failed request the next scan goes on where the last one stopped. Cloudflare does not document these fields, so if some or all of them cannot be read, the estimate says so.
- **The plain-language digest summary was missing since 20 November 2026.** Cloudflare retired its default model, `llama-3.2-3b-instruct`. The default is now `@cf/ibm-granite/granite-4.0-h-micro`, and settings that still name the old one are switched to it. A different model you chose stays. When a summary fails, **Settings › Digest** now says why.

### Fixed: npm packages

- **Findings say which repository and folder they were read from.** A Worker mapped to the wrong repository got another project's vulnerabilities, and nothing in the finding showed it.
- **Changing a Worker's repository takes effect at the next scan.** The earlier repository's packages and findings stayed for up to a day, also when you changed it while a scan was running.
- **The fixed version of an advisory is the one for your release line.** It could be an older version than the locked one, a major update you did not need, or a version the same advisory still affects.
- **Advisories after the eighth get their severity.** Only 8 were ever read, so a critical one could stay a Warning. The others now follow on the next scans, runtime dependencies first. One that OSV.dev does not answer about no longer holds up the rest, and is asked for again once a day.
- **Settings › npm Packages no longer calls a right mapping wrong after a GitHub owner was renamed.** A repository of the same name under another owner is offered as something to check, not as Cloudflare's answer. When Cloudflare was asked and nothing confirms a mapping, its row says so.

### Fixed: dashboard

- **A Worker page with two deploys in the same hour (or day, on longer ranges) never finished loading.** Its charts stopped on the second deploy and the page stayed on its placeholder. Such deploys now share one marker that names them.
- The Worker page could stop in the same way when a route and a custom domain have the same name.
- **Switching between accounts quickly could show one account's data under the other's name**, on the Overview, Timeline, Resources and Packages pages. A late answer is now dropped, and another account's data is cleared at once.
- **An acknowledge, snooze or restore that failed said nothing.** The page now shows why, and leaves the finding as it was.
- The finding about public preview URLs said that workers.dev is switched "off", in quotes, as if that were a name.

### Security

- Security updates and improvements.

## 1.1.5 (2026-11-24)

Passkeys and e-mailed sign-in links, repository suggestions for the Packages check taken from Workers Builds, clearer client digests and reports, and security updates and improvements.

### Upgrading

- `npm run deploy` applies migration 0020. Nothing changes until you add a passkey: until then you sign in with the passphrase as before.
- **Set a label for each client account** in **Settings › Accounts**. Client digests, group digests and the printable client report now name an account by that label, never by its name in Cloudflare (often `<email>'s Account`). Without a label it reads `Account <first 8 characters of the id>`.
- **If you used Auto-map in Settings › npm Packages, check your mappings.** Saved mappings are not changed by this release.

### Passkeys and e-mailed sign-in links

- **Passkeys.** Add one in the setup wizard or **Settings › Security**. Ambersight checks them itself, with no new dependency: same origin and host, user verified (fingerprint, face or PIN), signature by the stored public key (Ed25519, ES256, RS256), one use per challenge, and a counter that may not go backwards.
- **The first passkey turns passphrase sign-in off** and signs out every other session. The passphrase is kept for recovery: replace the `ADMIN_PASSPHRASE` secret and sign in with the new value under **Lost every passkey?**. That works once, ends every session and API token, and notifies the operators.
- **E-mailed sign-in links**, when e-mail is set up: sent only to the operators, valid once for 10 minutes, and only in the browser that asked. A link session lasts a day.
- **Sensitive steps need a passkey** while any exist: creating API tokens, removing a person's data, adding or removing passkeys, signing out other sessions. A link session can view and triage, but cannot add a way back in.
- **Sign out every other session**, in **Settings › Security**. Removing a passkey ends the sessions it signed in on other devices.
- The admin log records how each sign-in happened. Adding or removing a passkey, signing out other sessions and a recovery sign-in notify the operators.
- Passkeys are tied to the host. One added on `workers.dev` does not work on a custom domain; add one on each address you use.

### Packages: the repository comes from Cloudflare

**Settings › npm Packages** used to suggest a repository from the Worker's name, and **Auto-map** saved it, so a Worker built from a monorepo could be mapped to an unrelated repository whose name was part of its own.

- **The repository comes from Cloudflare when it can.** With the new optional *Workers CI Read* permission on `CF_API_TOKEN`, Settings reads the repository and root directory Workers Builds uses for each Worker and suggests that, with the lockfile format and the folder or monorepo workspace filled in. Add it under **My Profile › API Tokens › Edit › Account › Workers CI › Read**. It is not in the pre-filled token link and works only on a user-owned token. Without it everything else works as before.
- **Wrong saved mappings are shown, not rewritten.** A mapping that points at a different repository or folder than Cloudflare builds from gets a warning on its row and a **Use Cloudflare's repository** button. Nothing is stored until you press **Save**.
- **Name matches are guesses, and say so.** A repository is suggested by name only when it has the Worker's full name (ignoring case, punctuation and a suffix such as `-production`). Guesses are mapped by their own button, which lists every pair.
- **Add needs a repository.** An empty field no longer saves an invented `owner/<Worker name>`.
- **What is read.** Two new reads, only when a signed-in session opens that Settings tab, never by a scan, and neither is stored: the Workers Builds connection from Cloudflare, and from GitHub which lockfile names exist in the repository root and the build folder. No new host is contacted. See [SECURITY.md](SECURITY.md).
- **Docs.** `docs/checks.md` said the Workers Builds API needs an Edit permission; a Read level exists and is what this uses.

### Security

- Security updates and improvements.

## 1.1.4 (2026-11-23)

Expanded npm package tracking with multi-lockfile and monorepo support, opt-in OSV.dev vulnerability scanning, a redesigned tabbed Settings experience, improved navigation, Cloudflare limit updates, and security updates.

- `npm run deploy` applies migrations 0018 and 0019.
- **Multi-lockfile & monorepo Packages tracking**: read direct dependencies from `package-lock.json` (npm v2/v3), `pnpm-lock.yaml` (v6/v9), `yarn.lock` (Classic v1 & Berry v2+) and `bun.lock` (JSONC), including monorepo `workspace` paths with shared lockfile fetch deduplication.
- **Opt-in OSV.dev vulnerability checks (`packages:vulnerable`)**: check locked public npm dependencies against OSV.dev (free, no API key required), with daily caching, severity badges, advisory links and fixed version hints. Runtime major updates stay warnings while dev-only major updates report as info.
- **Upgraded Packages view & Worker detail card**: fleet summary stats, unmapped Workers list, **By Worker** and **By Package** views, urgency and alphabetical sorting, built-in plain-language filter explanations, CSV and Markdown export, and a **Packages** card on each mapped Worker's page.
- **Easier Packages setup & tabbed Settings UI**: Settings now uses left-sidebar tabs instead of one long scrolling page, with a dedicated **npm Packages** tab featuring step-by-step `GITHUB_TOKEN` setup, a GitHub repository picker with automatic pre-fill and one-click **Auto-map**, and a compact searchable Worker table built for 50+ Workers.
- **Grouped navigation & live badges**: top navigation grouped into **Monitor**, **Track** and **Settings**, with live count badges on **Findings** and **Packages** plus the `g p` shortcut.
- **Cloudflare limits & documentation alignment**:
  - **Cron Triggers**: Workers Paid limit updated to 1,000 (`cron:cron-count` reports at 800 and warns at 1,000).
  - **Variables and secrets**: `drift:vars-near-limit` now uses 64 on Free and 128 on Paid.
  - **Cron CPU time**: on Workers Paid, `cron:cron-cpu-near-limit` uses the Worker's own `limits.cpu_ms` when set, and 30 seconds otherwise.
  - **Error 1027 & spending docs**: clarified fail-open route behavior and Workers Paid spending/budget alerts.
  - **Check count**: updated to 92 checks across the README and `docs/checks.md`.
- **Security updates**: includes general security updates across the Worker backend and UI.

## 1.1.3 (2026-11-18)

A security and privacy release, from a full threat model of Ambersight. Nothing here needs a new Cloudflare service.

**Before you upgrade**

- `npm run deploy` applies migrations 0014 to 0017. Everyone is signed out once.
- An address named as a client or group digest recipient no longer gets alerts or the all-account digest, unless it is also in the new `DIGEST_OPERATORS` variable or has the client digest of every watched account and is in no group. If that leaves no operator, those e-mails stop and **Settings › Alerts** says so.
- Existing API tokens expire 90 days after the upgrade and stop receiving people's names. They keep access to all accounts. Scripts that create tokens must now send `accounts` and the passphrase.
- Requests that change something must come from the dashboard page and send JSON. A script that posts with a session cookie gets 403.
- A request naming an account this install does not watch gets 404 instead of the first account's data.
- A weak `ADMIN_PASSPHRASE` has to be replaced during first-time setup.
- Do not rotate `ADMIN_PASSPHRASE` in the first 15 minutes after deploying: an old unused token could attach itself to the new secret.

**Sign-in and credentials**

- A sign-in attempt costs the same however many addresses have tried, so a flood of attempts can no longer use up the daily D1 read allowance. IPv6 clients are limited per /64, and expired attempts are removed on schedule.
- During a sign-in pause, a browser that signed in before, or one that passes Turnstile, can still sign in, and a signed-in session can still change the passphrase.
- Replacing `ADMIN_PASSPHRASE` now always ends access, even after a passphrase was set in Settings.
- A copy of the database no longer allows fast guessing of `ADMIN_PASSPHRASE`.
- Common and repetitive passphrases are refused.
- Dashboard API responses are no longer kept in the browser's HTTP cache, and the dashboard cannot be framed by another site.

**API tokens**

- Tokens expire after 30, 90 or 365 days and stop working when the passphrase changes. Creating one asks for the passphrase.
- A token reads only the accounts chosen for it. People's names, repositories and personal account names are left out unless you grant them.

**Alerts and digests**

- Client and group recipients get only their own data, each in a separate e-mail.
- Delivery is tracked per channel. A failing webhook no longer repeats e-mail or skips the digest, chat alerts that do not fit stay due, and overlapping runs do not send twice.
- Accounts you no longer watch stop alerting.
- Messages, e-mail, webhooks and the AI summary no longer name people. Names chosen in Cloudflare are shown in quotes.

**Your data**

- **Record who made changes** (**Settings › General**) can be turned off, which also erases the names already stored.
- **Remove one person from stored data** (**Settings › Security**) finds an exact address or name and replaces it, after a preview and your passphrase.
- D1 query text is stored without its values, and error messages lose URLs and credential-shaped values.
- Accounts you stop watching follow the retention setting, cached views are cleared, and Settings says what is kept for how long.
- Excluded Workers keep only what the account-wide checks need.
- The offline copy holds less, expires after 7 days and is cleared when the session ends. Timeline and Worker pages need a connection.

**Monitoring and accountability**

- **Admin activity** in Settings records security-relevant changes. Changes that reduce detection also notify the operators, whatever the alert routes or quiet hours.
- Ambersight rechecks the API token's permissions and raises a critical finding if it gained more than expected. The token template no longer asks for Access by default.
- The Packages check compares only packages that came from the public npm registry, so private package names are not sent there. `GITHUB_REPO_ALLOWLIST` can limit which repositories it reads.
- Wildcard patterns run in linear time, CSV exports neutralize spreadsheet formulas, and scans get a lease and cooldown so they do not overlap or pile up.
- The Admin activity list no longer makes the Settings page scroll sideways on a phone.

## 1.1.2 (2026-11-12)

The biggest release yet: 13 months of history, a page per Worker, an Analytics page, budgets and a read-only API, built from the data each scan already reads. An hourly scan makes fewer Cloudflare API calls than before. Upgrading runs migrations 0011 to 0013; `npm run deploy` applies them.

- **Fewer false runaway alerts.** The "5x usual" checks compare an hour with the same hour of day over the last week when that is higher than the plain median, so a nightly batch or a daily peak no longer raises an alert. No check becomes more sensitive.
- **What changed just before.** A traffic, CPU or storage spike, or an error rise, that no deploy explains now names the binding that disappeared or the audit log change in the 6 hours before it.
- **Median CPU time and wall time** per Worker, read in the request that already reads CPU p99 (migration 0012). An account whose schema rejects these fields is asked without them, and again a day later. The Worker page charts them.
- **Monthly budget** per account on Workers Paid (**Settings › Accounts**): a finding at 80% of it, past it, and when the month-end forecast passes it, within the hour. The estimated bill shows the budget as a bar.
- **Read-only API tokens** (**Settings › Security**) for Ambersight's own JSON API: overview, analytics, Worker pages, findings and the timeline for Grafana or scripts. A token cannot change anything or read settings. Only a digest is stored (migration 0013). See [docs/api.md](docs/api.md).
- **Since your last visit** on the overview: findings opened, made worse and resolved since this browser last opened it.
- **Compare Workers**: tick two to four Workers in **Analytics › Trends** to see requests, error rate and CPU per request on shared axes.
- **Installable app**: add Ambersight to your home screen or dock. It opens offline with the last data it showed; signing out clears that copy.
- **Worker page** (`#/worker/<name>`): requests, errors, error rate, CPU p99 and CPU per request, subrequests, limit hits by type and cron runs over 24 hours to 12 months, with deploys marked on every chart. Each deploy shows error rate, CPU and traffic for the 24 hours before and after. Also the Worker's open and resolved findings with their history, recent changes (bindings removed, audit log), entry points and bindings. Every Worker name in the app now links here; old `#w-<name>` links still work.
- **Analytics page** with a time range from 24 hours to 12 months and a comparison with the period before:
  - **Trends**: totals with their change, requests and errors for the account, error rate and CPU per request, the Workers growing and shrinking fastest, and a sortable table of every Worker with a sparkline.
  - **Cost** (Workers Paid): the estimated bill per month, usage at list price per day, and Workers by cost per month and per million requests.
  - **Limits and storage**: each daily quota per day against its free limit, how often it ran above 70% or 90% or ran out, its usual busiest hour; storage size, growth per day and the date it reaches its cap at that pace.
  - **Reliability**: findings opened and resolved per day, median time to resolve by severity, deploys per day and how many were followed by a finding, and alert quality per check, which flags checks whose findings are mostly acknowledged or snoozed.
- **Findings inbox** (`#/findings`): open, acknowledged, snoozed and resolved findings, each with a **History**; **Restore** undoes an acknowledge or a snooze, one at a time or all at once.
- **Charts** with axes, units, gridlines, deploy markers and limit lines. Use the arrow keys on a focused chart to read each hour or day; screen readers announce each value. **Show data** opens the numbers as a table and **Download CSV** saves them; the Analytics tables export as CSV too.
- **Go to** with Ctrl+K or Cmd+K: any Worker, page or account by typing part of its name. `g` then `o`, `a`, `f`, `t`, `r` or `s` opens Overview, Analytics, Findings, Timeline, Resources or Settings.
- The time range, tab and status are in the URL, so a view can be bookmarked or shared.
- All of it reads Ambersight's own D1 database. Opening a page makes no Cloudflare API call.
- **History for 13 months.** Each complete UTC day is folded into daily tables (`metrics_daily`, `resource_daily`, `quota_daily`, `cron_daily`), kept for 400 days while the hourly rows keep their retention. Storage sizes are kept per day (`storage_daily`) instead of being overwritten. The upgrade builds the daily rows from the hourly history already stored (migration 0011).
- **Finding history.** Every open, reopen, escalation, resolve, acknowledge, snooze, restore and alert is recorded in `finding_events`, and each finding counts its reopens.
- **Undo acknowledge and snooze**, and list findings by status: `GET /api/findings?status=acknowledged`, `POST /api/findings/:id/restore` and the `restore` bulk action. `GET /api/findings/:id/history` returns a finding's events.
- **Splits that used to be thrown away are kept:** limit hits by type (CPU, memory), D1 rows read and written and read and write queries per database, KV reads, writes, deletes and lists per namespace.
- **Fewer Cloudflare API calls.** The hourly totals and the limit outcomes are read in one GraphQL request, the storage operations of every kind in one, and the daily storage sizes in one. An hourly scan now makes at most 3 GraphQL requests instead of up to 8. An account that rejects a combined request is read the old way and asked again a day later.
- **Faster, cheaper page loads.** The overview, All accounts, Timeline, Resources and Packages are built once per change and served from one D1 row, with an ETag: a browser that already has the current version gets a `304`. The dashboard's request count is written every 10 requests instead of once per request.
- **Scan log**: one row per scan in `scan_runs` (duration, calls, D1 rows, warnings, findings opened and resolved), kept 90 days.
- Fixed: the Self-cost panel showed the oldest day as today, and its bars ran backwards. The overview no longer sends an unused 24-hour series per Worker.

- **Explain in plain words** on every finding: what it means, why it matters, and numbered steps with where to click, written for people new to Cloudflare. Also in the `.md` export. A test fails if a check has no explanation.
- **Clean up leftovers.** Unused KV, D1, R2 and queues, and Workers with no traffic or never deployed, now show **How to remove it** with the exact `wrangler` command (a backup first for D1). Routes and custom domains left behind get the dashboard or API step. Ambersight still never deletes anything.
- **Export .md** next to **Needs attention** and **Housekeeping**: the findings as a Markdown checklist, and for Housekeeping every cleanup command in one block.
- **Is it safe to remove?** Storage not bound to any Worker now shows when it was last used, from any source (the API and S3 clients count too), its size and whether it is empty. One with operations in the last 48 hours is marked as still used and gets no delete command. Bindings are read from every Worker in the account, so storage used by an out-of-scope Worker is no longer reported as unbound.
- **Bound but idle**: four new checks, `zombies:bound-idle-kv`, `-d1`, `-r2` and `-queues`, for storage a Worker binds but has not used in 30 days.
- **Leaves behind**: a Worker with no traffic or never deployed lists the storage only it uses, and **How to remove it** includes the commands for that storage.
- **Resources page** with every KV namespace, D1 database, R2 bucket and queue: who binds it, size, last use and status. Housekeeping shows what removing the unused storage would free and how many items were resolved this week; the digest has the same count.
- No new API calls or token permissions. One small table, `resource_activity`, keeps one row per resource, written at most every 6 hours (migration 0010). "No operations" is only claimed for a storage kind read without a gap for the whole period.
- Fixed: long cleanup commands widened the page on phones, and a missing space in **How to remove it**.
- **Packages (opt-in, off by default).** Map a Worker to its GitHub repository in **Settings › Checks** and the new **Packages** page shows each direct npm dependency as *locked → latest*. Two checks: `packages:outdated` (Warning when a major version behind) and `packages:lockfile-unreadable`. Needs a separate fine-grained `GITHUB_TOKEN` with *Contents: Read*; the Cloudflare token stays read-only. Reads `package-lock.json` v2/v3 once a day, inside the scan's subrequest budget (migration 0009).

## 0.1.1 (2026-11-10)

Everything here is built on free Cloudflare features and keeps the read-only token. See [docs/research/free-cloudflare-features.md](docs/research/free-cloudflare-features.md) for why each one was chosen.

- **Several accounts in one install.** Tick the accounts to watch in the setup wizard or **Settings › Accounts**; an account switcher and an **All accounts** view appear. Each account can have its own label, plan and client digest. Existing installs keep their history (migration 0005).
- **74 checks** (from 39):
  - every free daily limit, not just requests: D1 rows, KV reads/writes/deletes/lists, Durable Objects, Queues, Workflows, Workers AI;
  - storage caps for D1 (per database and per account), KV, R2 and Durable Objects;
  - idle loops (Durable Object alarm or Queue retry loops with no traffic) and bursts on new Workers;
  - Pages failed deploys and `pages.dev` exposure;
  - audit log: new members and API tokens;
  - certificates expiring, failed or stuck; DNS records pointing at deleted Pages projects or Workers;
  - stuck gradual rollouts; config drift (bindings that disappeared, staging vs production, the 64-variable limit);
  - expensive D1 queries; subrequests close to 50 per invocation on Free;
  - log volume under the per-GB pricing from 1 December 2026;
  - Ambersight's own API token expiring; `nodejs_compat` as a redundant flag from 2026-08-04.
- **Estimated bill** on Workers Paid: month to date, month-end forecast, costliest Workers, and dollars on runaway findings.
- **Timeline** adds Cloudflare's own notifications, the audit log, Pages deploys, and (opt-in) Cloudflare status incidents; deploy authors are filled in from the audit log.
- **Digest**: monthly frequency, free-limit headroom, biggest traffic changes, estimated bill, a section per account, client digests per account.
- **Client report** per account for 7 or 30 days, printable (Print saves it as PDF).
- **Alerts**: an alert after 3 failed scans in a row; an optional note when Cloudflare reports an active incident.
- **Zones** are read on a cursor, so all of them are covered instead of the first 20.
- **Optional, free bindings**, all off by default: a scan queue (every account on time, large fleets in one go), a Workers AI digest summary, and Turnstile on sign-in.
- The pre-filled token link adds Pages, SSL and Certificates, and DNS Read.
- **Lighter on D1 and CPU.** With 200 Workers and 30 days of history, an hourly scan now reads about 34,000 D1 rows instead of 293,000 and writes about 640 instead of 2,300 (roughly 0.8 million reads and 16,000 writes a day, inside the Free plan's 5 million and 100,000). Writes skip unchanged rows, the no-traffic check uses each Worker's last active hour, four unused indexes are gone (migration 0008), the overview reads the metrics once, and medians use quickselect.

## 0.1.0 (2026-11-09)

The first public release.

- **Fleet overview** with the free request budget, requests and errors today, and findings grouped by check and ranked by severity.
- **39 checks** across the free plan budget, runaway usage, storage and log costs, errors and limits, cron health, deprecations, exposure, and zombies and orphans. See [docs/checks.md](docs/checks.md).
- **Deploy timeline** that flags the deploy a new problem started after.
- **Alerts** by e-mail, Slack, Discord, Telegram, ntfy or any JSON webhook, with per-severity routing, quiet hours, and a daily or weekly digest, including one per group.
- **Groups, tags, scope rules and per-Worker thresholds**, with `config.json` export and import.
- **Setup wizard** that refuses a token with any write permission.
- **Self-cost panel** showing what Ambersight itself uses.
- **Security**: hashed sessions, `__Host-` cookies, origin checks, and a sign-in lockout per address and across addresses.
