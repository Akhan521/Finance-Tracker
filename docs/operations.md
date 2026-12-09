# Operations

How the live copy is set up and kept safe. Values that identify the live
deployment (project ref, URLs, the sender address, family emails) never go
here (D32); this file names things and says where they live.

## Accounts

All held by Aamir, each with a strong unique password in Apple Passwords.

| Account | Protection | Used for |
|---|---|---|
| Dedicated Gmail sender | 2-Step Verification; app password "Supabase" | Sends sign-in codes, invites, reminders |
| Supabase (owner of project A, Free plan) | 2FA (authenticator app) | Database, Auth, Edge Functions |
| GitHub (`Akhan521`) | Secret scanning and push protection on the repo | Code, CI |
| Cloudflare (Free plan, no card) | 2FA (authenticator app) | Workers static assets hosting for the app (D35). The Mac's wrangler login is limited to `account:read`, `user:read`, `workers_scripts:write` (plus `offline_access`); wrangler telemetry is off |

## Secrets

Names and where they live. Never the values.

| Name | Lives in | Used by |
|---|---|---|
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE` | Supabase Edge Function secrets | `_shared/email.ts` (`smtp.gmail.com`, `465`, `true`) |
| `SMTP_USER` | Supabase Edge Function secrets | `_shared/email.ts` (the sender Gmail address) |
| `SMTP_PASS` | Supabase Edge Function secrets; Apple Passwords | `_shared/email.ts` (the Gmail app password) |
| `MAIL_FROM_NAME` | Supabase Edge Function secrets | `_shared/email.ts` (`Bills`) |
| Auth SMTP password | Supabase dashboard (Auth → SMTP) | Sign-in code emails (same app password) |
| `health_token` | Supabase Vault (project A); Apple Passwords | `public.health_check`, the daily health workflow |
| `APP_URL` | Supabase Edge Function secrets | `functions/invite` and `functions/daily` (the app's own https address, used for the link in emails; it stays out of the repo, D32; the functions refuse anything but https, or http for localhost) |
| `CRON_SECRET` | Supabase Edge Function secrets; Apple Passwords | `functions/daily` (header `x-cron-secret`; at least 32 characters) |
| `cron_secret` | Supabase Vault (project A) | The `reminders-daily` cron job; equals `CRON_SECRET` |
| `functions_url` | Supabase Vault (project A) | The `reminders-daily` cron job (`https://<project-ref>.supabase.co/functions/v1`). Not secret, but kept out of the repo and out of the job text |
| `ALLOWED_ORIGIN` | Supabase Edge Function secrets | `functions/invite` and `functions/delete-account` (the app's own origin; CORS answers only it) |
| `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `HEALTH_TOKEN` | GitHub repo secrets | `.github/workflows/daily-health.yml` (`HEALTH_TOKEN` equals the Vault `health_token`) |
| `bills-backup-db-url`, `bills-backup-db-password`, `bills-backup-b2-key-id`, `bills-backup-b2-app-key`, `bills-backup-b2-bucket` | Keychain on Aamir's Mac (the database password also in Apple Passwords) | `scripts/weekly-backup.sh` (D37) |
| Backblaze master key | Apple Passwords | Downloading a backup for a restore; making a new narrow key |
| age private key | Apple Passwords, and on paper | Decrypting a backup (the public key, not secret, is `~/.config/bills/age-recipient.txt`) |

Supabase adds its own `SUPABASE_*` secrets to every function (URL, keys,
database URL); they are not set by hand and never leave Supabase.

Set function secrets with `npx supabase secrets set --env-file <file outside
the repo>`, then delete the file. If the app password might be exposed,
revoke it at myaccount.google.com/apppasswords, make a new one, and update
both places above.

## Production settings checklist

The live project does **not** read `supabase/config.toml`. Set and check each
of these by hand in the dashboard (verified 2026-11-05 unless noted; the whole
list, accounts included, was checked again on 2026-12-08 for Task 25 and
matched).

**Authentication → Sign In / Providers**
- [x] Email: the only provider enabled (Phone, SAML, Web3, and every social
  provider disabled)
- [x] Allow new users to sign up: on (the invite-only hook in V5 does the
  gating)
- [x] Allow manual linking: off
- [x] Allow anonymous sign-ins: off
- [x] Confirm email: on
- [x] Secure email change: on
- [x] Email OTP expiration: `600` seconds
- [x] Email OTP length: `6`

**Authentication → Rate Limits**
- [x] Rate limit for sending emails: `10` per hour (D32)
- [x] Minimum interval per user: `60` seconds
- [x] Token verifications: `30` per 5 minutes per IP (default; observed
  ~30 in V3)

**Authentication → Emails → SMTP Settings**
- [x] Custom SMTP on: `smtp.gmail.com`, port `465`, sender name `Bills`, the
  Gmail address as sender and username, the app password

**Authentication → Emails → Templates**
- [x] Magic link or OTP, Confirm sign up: subject "Your Bills sign-in code",
  body = `supabase/templates/code.html`
- [x] Invite user, Change email address, Reset password, Reauthentication:
  subject "Your Bills code", body = `supabase/templates/code.html`

**Project Settings → Data API** (verified 2026-12-01)
- [x] Exposed schemas are exactly `public` and `graphql_public`; never `net`,
  `cron`, `vault` or `extensions`. Supabase grants the API roles access to
  `net` and PUBLIC can run `net.http_post`, so exposing it would let anyone
  send HTTP requests from the database and read queued headers (D36).
- [x] Extra search path is `public, extensions`; never `net` or `cron`.
  GraphQL reflects every schema on the search path where the role has usage,
  and anon has usage on `net`, so `net` there would offer `http_post` to anon
  even with the exposed schemas clean (D36).
- [x] Automatically expose new tables: **off** (Supabase recommends it off).
  New objects get no API access until a migration grants it, so a forgotten
  grant fails closed. It also stops the default grants to `service_role` on
  new tables, sequences and functions: a migration whose object an Edge
  Function uses with the secret key must `grant ... to service_role`
  explicitly (the local stack still has the old defaults, so tests won't
  catch a missing grant).

**Authentication → Auth Hooks** (verified 2026-11-06)
- [x] Before User Created: enabled, Postgres, `public.hook_before_user_created`
  (from migration `sign_up_gate`; applied with `npx supabase db push --linked`)

**Database → Vault and tables**
- [x] Vault secret `health_token` exists (see "Keep-alive and health").
- [x] Migrations `health` and `backup_health` applied: `public.job_runs`
  records each reminder, maintenance and backup run, and the daily health
  workflow reads it through `health_check`.

**Database → Extensions, Vault and the daily job** (see "Daily reminders"; verified 2026-12-01)
- [x] Migration `cron` applied: `pg_cron` and `pg_net` are enabled (`pg_net` in
  schema `extensions`).
- [x] Vault secrets `cron_secret` and `functions_url` exist.
- [x] Edge Function secret `CRON_SECRET` is set, and the same value is the
  Vault `cron_secret`.
- [x] Function `daily` is deployed with JWT verification off
  (`--no-verify-jwt`).
- [x] Cron job `reminders-daily` exists and is active
  (`select jobname, schedule, active from cron.job;`).

**Database → nightly upkeep and retention** (see "Nightly upkeep and
retention"; verified 2026-12-03)
- [x] Migrations `maintenance`, `heads_ups` and `heads_up_gate` applied.
- [x] Cron job `maintenance-daily` exists, runs `15 9 * * *` as `postgres`,
  is active, and its command is only `select public.run_maintenance()`.
- [x] `run_maintenance` can't be run by any API role; `claim_heads_ups` and
  `release_heads_up` only by `service_role` (explicit grant).
- [x] Triggers `bills_archived_at_guard`, `households_reset_heads_up` and
  `profiles_reset_heads_up` exist and are enabled.
- [x] `postgres` bypasses RLS (`select rolbypassrls from pg_roles where
  rolname = 'postgres';` is `true`); otherwise the session cleanup would
  silently delete nothing, because `auth.sessions` has RLS on.

**Accounts** (verified 2026-12-08)
- [x] Two-factor sign-in on the Supabase, sender Gmail, GitHub, Cloudflare and
  Backblaze accounts.
- [x] The Supabase organization has one member, Aamir (Owner).
- [x] Backups: the newest `backup` run in `job_runs` is ok and under 10 days
  old (see "Weekly backups").

**Seen from outside** (2026-12-08). With the publishable key, Supabase's API
gateway refuses any request that asks for another schema (`Accept-Profile`)
with "Secret API key required", and `pg_graphql` is not enabled, so GraphQL
answers nothing. Both are stricter than the settings above require.

**The approved list.** Emails that may sign up without an invite live in
`public.approved_emails`. Manage them in the SQL editor, always lowercase:
`insert into public.approved_emails (email) values ('<email>');`. No client
can read or change this table.

## Keep-alive and health

**What runs.** `.github/workflows/daily-health.yml` runs every day at 17:00
UTC (about an hour after the 8 a.m. PST reminder run, D29). It POSTs to the
database function `public.health_check`, which counts as activity, so the free
Supabase project does not pause after 7 idle days (D27, D31). The function
returns only `ok`, `last_reminders_ok_at`, `last_maintenance_ok_at`,
`last_backup_ok_at` and `failures_24h`. Its table, `public.job_runs`, is where
the reminder, maintenance and backup jobs record each run (Task 21 writes to
it); no client can read it.

**Repo secrets it needs** (Settings → Secrets and variables → Actions):
`SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `HEALTH_TOKEN`. No secret API key
is ever given to GitHub Actions.

**Create the token without it passing through anyone.** Generate it on your
own machine, store it in Apple Passwords, and paste it straight into the two
places that need it:
1. `openssl rand -hex 32` in a terminal (copy it; do not paste it into chat).
2. Preferred: Supabase dashboard → Integrations → Vault → Add secret, name
   `health_token`, value the token. This keeps it out of SQL editor history.
   Alternative: in the SQL editor, `select vault.create_secret('<token>', 'health_token');`
   (it stays in the editor's history; delete that entry afterward). To rotate,
   edit the secret in the Vault UI or use
   `select vault.update_secret(id, '<new token>') from vault.secrets where name = 'health_token';`,
   then update the GitHub secret to match.
3. GitHub: `gh secret set HEALTH_TOKEN` (it prompts; paste the same token), or
   the repo settings page.

**Run it by hand.** Actions tab → "daily health" → Run workflow
(`workflow_dispatch`), or `gh workflow run daily-health.yml`. Green means the
request succeeded and the token matched.

**The watchdog is on** (Task 23, since 2026-12-04). The workflow's
`WATCHDOG_ENFORCE` is `'true'`, so the run fails, and GitHub emails a failure
notice, when any of these holds:
- no successful `reminders` run in the last 26 hours,
- no successful `maintenance` run in the last 26 hours,
- no successful `backup` run in the last 10 days,
- any failed run in the last 24 hours,
- an HTTP error, a timeout, or a wrong token.

GitHub often starts scheduled runs late (by several hours on some days); the
26-hour window absorbs that, so a late run is not a false alarm.

**When it goes red.** The run prints only `ok`, the three last-success times
(reminders, maintenance, backup) and `failures_24h`. Check `public.job_runs`
(`select job, started_at, ok, detail
from public.job_runs order by id desc limit 10;`) and `cron.job_run_details`
to see which job failed and which step, fix the cause, then re-run the job by
hand ("Daily reminders" or "Nightly upkeep and retention") and the workflow.
A failed run stays in the 24-hour count, so the check turns green again a day
after the failure even once things are fixed. A failed backup counts there too.
A red caused by a stale or null `last_backup_ok_at` is fixed by running the
weekly backup by hand on Aamir's Mac (see "Weekly backups").

**Warnings.**
- If GitHub emails that a workflow will be disabled, re-enable it by hand. A
  workflow re-enabled by the bot may send its failure emails to the bot
  instead of Aamir.
- Changing the Gmail password cancels its app passwords. Create a new one and
  update Supabase's SMTP setting and the function secrets right away, or
  sign-in codes, invites, and reminders stop.

## Daily reminders

**What runs.** The pg_cron job `reminders-daily` runs every day at 16:00 UTC,
which is 8 a.m. Pacific standard time and 9 a.m. during daylight saving (D29).
It uses `pg_net` to POST to the Edge Function `daily`, sending the header
`x-cron-secret`. The function claims every reminder due today (each person's
own time zone decides "today"), sends one email per person, and records the run
in `public.job_runs` (job `reminders`): one row per run, with counts only
(never names or emails). The job text holds no secret and no URL: it reads
`functions_url` and `cron_secret` from Vault each time it runs.

**Order of steps for the first live setup.**
0. Tell the household first: the first run sends a backlog (see the heads-up
   below).
1. Check Project Settings → Data API: exposed schemas are exactly `public` and
   `graphql_public`, and Extra search path is `public, extensions`. This comes
   before the push, because the push is when Supabase's grants on `net` appear.
2. `npx supabase db push --linked` (applies the `reminders` and `cron`
   migrations). Never `--include-seed`. Then run the REST and GraphQL exposure
   probes from "Outside checks" now, so the gate is confirmed before the
   secret and the job exist.
3. Create the secret (below).
4. Add the Vault `functions_url` (below).
5. `npx supabase functions deploy daily --no-verify-jwt`.
6. Create the job (SQL below).
7. Confirm the two secret copies match (digest check below).
8. Run it by hand once and check the log (below). This is when emails first
   go out, so the household must already know (step 0).
9. Do the outside checks (below).

**Heads-up before the first live run.** The first run sends a backlog (overdue
bills up to 7 days back, upcoming ones up to each person's lead days ahead) to
everyone with reminders on, and personal reminders default to on. Tell the
household first.

**Create the secret without it passing through anyone.** Same pattern as
`health_token`:
1. In a plain Terminal window (never through Claude Code or a `!` command),
   run `openssl rand -hex 32 | tr -d '\n' | pbcopy`. The value goes to the
   clipboard and never appears on screen. The `tr` matters: without it the
   clipboard keeps openssl's line ending, both dashboard fields store it,
   and every run fails with 401 (HTTP strips trailing whitespace from the
   header, so the function receives 64 characters, not 65).
2. Paste it into Apple Passwords, then into the Vault UI (Integrations →
   Vault → Add secret) as `cron_secret`.
3. Paste the same value into the dashboard (Edge Functions → Secrets) as
   `CRON_SECRET`. The dashboard keeps it out of shell history.
   Then clear the clipboard with `pbcopy < /dev/null`, in case a clipboard
   manager or Universal Clipboard keeps the value.
4. Rotation: change both to the same new value, run the digest check below,
   and rotate away from 16:00 UTC so no run lands mid-change.

**Confirm the two copies match without revealing them.** Supabase shows each
function secret as the plain SHA-256 hex digest of its value (dashboard Edge
Functions → Secrets, or `npx supabase secrets list`; verified 2026-12-01).
Compare it with the Vault copy:
`select encode(extensions.digest(decrypted_secret, 'sha256'), 'hex') from vault.decrypted_secrets where name = 'cron_secret';`
Equal digests mean equal values. They don't catch a stray character that
both copies share, so also check the shape (it must return `true`):
`select decrypted_secret ~ '^[0-9a-f]{64}$' from vault.decrypted_secrets where name = 'cron_secret';`
The hand run below must then return 200, not 401.

**The functions URL.** In the Vault UI add a secret named `functions_url` with
the value `https://<project-ref>.supabase.co/functions/v1` (your project's
ref; never written in the repo).

**Deploy the function.** The live project does not read `config.toml`, so say
it explicitly:
`npx supabase functions deploy daily --no-verify-jwt`

**Create the job.** Never run `supabase db push --include-seed`: it would
write the local kong URL and placeholder secret into production Vault. Run
this once in the SQL editor (it is the same statement as `supabase/seed.sql`
and contains no secret). Running it again updates the job by name:

```sql
select cron.schedule(
  'reminders-daily',
  '0 16 * * *',
  $job$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'functions_url') || '/daily',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  ) as request_id;
  $job$
);
```

`timeout_milliseconds := 60000` matters: pg_net's default of 2 seconds would
cut off a send in progress.

**Check and manage it.**
- See it: `select jobname, schedule, active from cron.job;`
- Remove it: `select cron.unschedule('reminders-daily');`
- Recent runs: `select * from cron.job_run_details order by start_time desc limit 5;`
  (whether the job started), `select id, status_code, content, created from net._http_response order by id desc limit 5;`
  (what the function answered), and
  `select job, ok, detail, finished_at from public.job_runs where job = 'reminders' order by id desc limit 5;`
  (what it did). pg_net deletes `net._http_response` rows after its TTL (6
  hours by default); for older runs use `public.job_runs` and
  `cron.job_run_details`.

**Run it by hand once.** This sends real reminder emails right away and
claims that day's reminders, so the 16:00 UTC run will skip them. In the SQL
editor run the job's own statement: the
`select net.http_post(...)` part of the command above. Wait a few seconds,
then check `net._http_response` shows status `200` and `public.job_runs` has a
new `reminders` row with `ok` true. Then open one `daily` invocation in the
dashboard's logs, expand its metadata and request headers, and confirm
`x-cron-secret` does not appear and only the function's fixed log strings do.
If the secret ever appears, rotate it (step 4 of "Create the secret").

**Outside checks after a deploy** (from your terminal; do not paste the URL or
key anywhere shared). Set
`FN=https://<project-ref>.supabase.co/functions/v1/daily` (the Vault
`functions_url` is the base without `/daily`):
- `curl -i "$FN"` (GET) answers 405.
- `curl -i -X POST "$FN"` (no header) answers 401 with the body
  `{"error":"unauthorized"}`. That body comes from the function itself, so it
  proves JWT verification is off and the secret check is on.
- `curl -i -X POST -H 'x-cron-secret: wrong' "$FN"` answers 401.
- `curl -i -X POST -H 'x-cron-secret: local-cron-secret-placeholder-0123456789abcdef' "$FN"`
  answers 401. That value is the public local placeholder in
  `supabase/functions/.env.example`; a 200 would mean production was set from
  the local file.

The database must also stay out of the Data API (D36). Each of these must be
refused:
- `curl -i "https://<project-ref>.supabase.co/rest/v1/job?select=*" -H "apikey: <publishable key>" -H "Accept-Profile: cron"`
  answers 406 with code `PGRST106`. The same with `Accept-Profile: net` on
  `.../rest/v1/_http_response` also answers 406 `PGRST106`.
- A GraphQL probe as anon: POST `https://<project-ref>.supabase.co/graphql/v1`
  with the same `apikey` header and body
  `{"query":"mutation { http_get(url: \"https://example.com\") }"}`
  answers "Unknown field" (or "pg_graphql extension is not enabled"). If `net`
  were exposed this would send one harmless GET, which is why `http_get` (not
  `http_post`) is used.

**Alert note.** A day with no ok `reminders` row in `job_runs` means look right
away. `health_check` reports it (`last_reminders_ok_at`), and the watchdog
fails on it. A run cut off mid-send can lose that day's
reminders but never duplicates them.

## Nightly upkeep and retention

**What runs.** The pg_cron job `maintenance-daily` runs `public.run_maintenance()`
every day at 09:15 UTC (1:15 a.m. PST, 2:15 a.m. PDT). It calls SQL only, with no
URL or secret, so it lives in a migration and needs no setup by hand. Each step
runs on its own; a failing step doesn't stop the others and marks the run not
ok. In order:
1. Extend every live bill's entries to 12 months ahead.
2. Delete entries (their payments and reminder claims go with them) past the
   window.
3. Delete change history past the window.
4. Delete archived bills past the window that have no entries and no history
   left.
5. Delete sign-in sessions older than 30 days (D23); their refresh tokens go
   with them, so a device signs out within about an hour of the next run.
6. Delete invites that ended more than 30 days ago, and `job_runs` rows older
   than 90 days.
7. Record the run in `public.job_runs` (job `maintenance`): counts and failed
   step names only, e.g. `extended=ok entries=0 history=0 bills=0 sessions=0
   invites=0 job_runs=0 failed=none`.

**The windows (D12).** Household data uses the household's "Keep history for"
(owners change it on the Household screen); personal data uses the person's own
(Settings). "Never" deletes nothing. The shortest window is 1 year.

**The 30-day heads-up gate.** Steps 2 to 4 delete a household's or person's old
data only once their heads-up went out more than 30 days ago. The heads-up is
emailed by the `daily` function after reminders, about a month before data first
passes the window: to the household's owners for household data, to the person
for personal data. Changing a window resets the heads-up, so deletion pauses
until a new heads-up is 30 days old. A failed email is retried the next day.

**Check it.**
- `select jobname, schedule, active from cron.job;`
- Recent runs: `select started_at, ok, detail from public.job_runs where job =
  'maintenance' order by id desc limit 5;` and `cron.job_run_details` for the
  scheduler's view.
- Who has had a heads-up: `select count(*) from public.households where
  heads_up_sent_at is not null;` (the same for `public.profiles`).

**Run it by hand** (only if a nightly run failed and the cause is fixed):
`select public.run_maintenance();` in the SQL editor. It can delete data that
is past its window and gated, exactly as the nightly run would.

**Accepted risks.**
- A lost heads-up: if a heads-up email fails and giving the claim back also
  fails, or the function stops between claiming and sending, that data is
  deleted 30 days later without the email. The run is recorded as failed.
- A co-owner may get a second copy of a heads-up when another owner's email
  fails.
- An owner can change the household window back and forth to re-send heads-ups
  to co-owners (a nuisance, no data exposed).
- The heads-up says "Bills and payments" even when only change history is old.

## Deploy

The app is a static build served by a Cloudflare Worker with static assets only
(free plan, D35). The deploy script is `scripts/deploy.mjs`. Nothing that
identifies the live deployment is committed (D32): the values live in the
git-ignored `.env.production.local`, and the Worker config is generated into the
git-ignored `.wrangler/` folder for each run and deleted afterwards.

**`.env.production.local` holds three names:**
- `VITE_SUPABASE_URL`: the project's `https://<project-ref>.supabase.co`
  address, no path.
- `VITE_SUPABASE_PUBLISHABLE_KEY`: the `sb_publishable_...` key only. The
  script refuses a secret key.
- `WORKER_NAME`: the Worker's name, a lowercase slug (1 to 63 letters, digits
  or dashes).

**Commands.**
- `npm run preview:prod`: builds with the local stack's `.env.local`, applies
  the security headers, checks the bundle for secrets, and serves it at
  `http://localhost:8788` with `wrangler dev`. No Cloudflare account is needed.
- `npm run deploy -- --check`: the full production pipeline (clean `main`,
  `.env.production.local` only, checks, build, secret scan) ending in
  `wrangler deploy --dry-run`. Nothing is uploaded.
- `npm run deploy`: the same, then `npx wrangler deploy`. It refuses to run
  unless the current branch is `main` and the working tree is clean, and it
  rejects any argument other than `--local` or `--check` (never both).
  Wrangler's stdin is disconnected.

**Why the deploy has these guards.**
- Wrangler auto-answers its own prompts when it isn't in an interactive
  terminal. Silent subdomain auto-registration happens only when wrangler
  detects an AI agent from environment variables (it then registers a
  workers.dev subdomain from the package name, with no prompt). A plain
  non-interactive shell declines and fails instead. So the script gives every
  wrangler process an allowlisted environment with no agent markers.
- The dry run (`wrangler deploy --dry-run`) validates the config and assets
  only. Account-side prompts (subdomain, overwrite) first appear on the real
  deploy. The script therefore also watches the real deploy's output (URLs, keys,
  emails, the Worker name and local paths are redacted) and exits non-zero
  with a warning if a prompt was auto-confirmed or a subdomain registration
  was mentioned. Check the account by hand if that happens.
- Both runs use `--strict`, so overwrite and secret confirms abort instead of
  returning yes. Wrangler writes no log files and no metrics, and the generated
  `.wrangler/deploy/` folder is removed after every run, including on Ctrl-C.

**Steps that need Aamir.**
1. Create a free Cloudflare account (no card).
2. Run `npx wrangler telemetry disable` once.
3. Run `npx wrangler logout`, then
   `npx wrangler login --scopes account:read user:read workers_scripts:write`.
4. In the Cloudflare dashboard (Workers & Pages, then the subdomain setting),
   set the account's workers.dev subdomain yourself, with a name that doesn't
   identify you. Also confirm that no Worker named `WORKER_NAME` exists yet.
5. Fill in `.env.production.local`. Run `npm run deploy -- --check`, then
   `npm run deploy`, yourself in a separate macOS Terminal window (not through
   Claude Code and not with `!`).
6. Find the live address in the Cloudflare dashboard (the Worker's Settings,
   then Domains & Routes), since the script redacts it from its output. Set
   Supabase Auth Site URL to that workers.dev address.

## Weekly backups

**What runs.** A macOS `launchd` job (`local.bills.weekly-backup`) runs
`scripts/weekly-backup.sh` every Sunday at 10:00 local time, or at the next
wake if the Mac was asleep (D37). The script dumps the data of the `public`
and `auth` schemas with PostgreSQL 17's `pg_dump`, compresses it, encrypts it
with `age` to the public key, uploads it to the private Backblaze B2 bucket
(Object Lock, D26), checks the upload's name and size (`b2 file upload` also checks the file's
SHA1 on the server), and records the run in
`public.job_runs` as job `backup`. The live sign-in tables (sessions, refresh
and one-time tokens, flow state, audit log, MFA challenges) are left out. The
plaintext never touches disk. A run with a dump under 1 KB is refused. The
daily health check fails, and GitHub emails, when no backup has succeeded in
10 days.

**One-time setup** (in Terminal.app on the Mac that will run it; each Keychain
command prompts for the value, so nothing lands in shell history):
1. `brew install postgresql@17 age b2-tools` (age must be 1.3 or newer).
2. In Supabase, Connect, the "Direct / Connection string" tile: Connection
   Method "Session pooler", Type "URI" (not "Direct connection", which is IPv6
   only on the free plan, and not "Transaction pooler"; never enable the paid
   IPv4 add-on). Copy the URL **without the password**, in the form
   `postgresql://postgres.<project-ref>@<pooler-host>:5432/postgres`. The box
   shows `:[YOUR-DATABASE-PASSWORD]` in it; the script refuses a URL that
   contains a password. The Keychain prompt hides input, so it cannot be edited
   there. Fix it on the clipboard first: after copying, run
   `pbpaste | sed -E 's/:\[[^]]*\]@/@/' | pbcopy`, then `pbpaste` to check the
   result. Then store it: `security add-generic-password -a "$USER" -s bills-backup-db-url -w`
3. The database password: Database, Settings, Reset database password (not the
   Gmail app password, not the Supabase account password, not an API key). Save
   it in Apple Passwords too:
   `security add-generic-password -a "$USER" -s bills-backup-db-password -w`
4. The narrow Backblaze key (listBuckets, listFiles, writeFiles on the backup
   bucket only), then the bucket name:
   `security add-generic-password -a "$USER" -s bills-backup-b2-key-id -w`,
   `security add-generic-password -a "$USER" -s bills-backup-b2-app-key -w`,
   `security add-generic-password -a "$USER" -s bills-backup-b2-bucket -w`
5. The age public key (`age1pq1...`, not secret; the private key stays in
   Apple Passwords): `mkdir -p ~/.config/bills`, then save the key as the only
   content of `~/.config/bills/age-recipient.txt`.
6. Supabase's CA certificate (public, not secret): Database, Settings, SSL
   Configuration, Download certificate, then
   `mv ~/Downloads/<downloaded file> ~/.config/bills/supabase-ca.crt`. The
   backup connection verifies the server certificate against it and uses SCRAM
   authentication only; channel binding is not offered by the pooler. If `--check` later shows a
   failed database connection after Supabase changes its certificate, download
   the certificate again to the same path.
7. `scripts/weekly-backup.sh --check` prints only OK or MISSING lines. Fix
   every MISSING line; it exits 0 when ready.
8. Run `scripts/weekly-backup.sh` once by hand and confirm the check below.
   Afterwards `ls -la ~/.b2_account_info ~/.config/b2 2>/dev/null` should show
   nothing new: the script keeps b2's login cache in a temporary directory it
   deletes. An older `~/.b2_account_info` left from creating the narrow key
   with the master key may still be there (`b2 account clear` can leave the
   file behind): delete it with `rm ~/.b2_account_info`.
9. `scripts/install-weekly-backup.sh` writes the plist into
   `~/Library/LaunchAgents` and loads it. `scripts/install-weekly-backup.sh --uninstall`
   unloads and removes it.

**Checking it.**
- The log: `tail ~/Library/Logs/bills-weekly-backup.log`. It holds timestamps,
  step names and byte counts only. A failed run also shows a macOS
  notification ("Bills backup failed: see the log").
- The record: `select started_at, ok, detail from public.job_runs where job = 'backup' order by id desc limit 5;`
  Success shows `bytes=<n>`; failure shows `failed=<step>` (dump, upload,
  verify or record; see below for failures before that).
- The watchdog: the health run prints `last_backup_ok_at`; it should be
  within the last 7 days (or 10 at worst).
- The bucket: use a throwaway login cache and read the key from the Keychain
  into the environment (never into the command line), then delete the cache:
  ```
  d=$(mktemp -d); export B2_ACCOUNT_INFO="$d/info"
  B2_APPLICATION_KEY_ID=$(security find-generic-password -a "$USER" -s bills-backup-b2-key-id -w) \
  B2_APPLICATION_KEY=$(security find-generic-password -a "$USER" -s bills-backup-b2-app-key -w) \
  b2 ls --long "b2://$(security find-generic-password -a "$USER" -s bills-backup-b2-bucket -w)/"
  rm -rf "$d"; unset B2_ACCOUNT_INFO
  ```
  or use the Backblaze web UI. Files are named `bills-<UTC time>.sql.gz.age`;
  Object Lock keeps each for 56 days and the lifecycle rule removes old ones.

**Running it by hand.** `scripts/weekly-backup.sh` in Terminal.app, any time.
It makes a new file each run and records itself like the scheduled run.

**When the watchdog emails about a backup.** The Mac was probably off, asleep
for over a week, or logged out, or a step is failing. Check the log and the
`job_runs` rows above. Any failure before the database connection succeeds
(missing tools or Keychain items, a URL problem, a wrong password, an
unreachable database) shows up only in the notification, the log and the
10-day alarm, not in `job_runs`: run `scripts/weekly-backup.sh --check`.
Failures after the connection check are recorded: `failed=dump` (a dump
problem such as a tool version other than 17), `failed=upload` or
`failed=verify` (a bad Backblaze key or bucket name), `failed=record` (a
database problem). After the fix, run the script by hand. A failed run stays in the 24-hour failure count, so the health check
turns green a day after.

## Restore

Backups hold data only, so the schema comes from this repo's migrations. The
restoring Mac needs `age` 1.3 or newer and `psql` 17.6 or newer (Homebrew's
`postgresql@17` is not on the PATH: use `/opt/homebrew/opt/postgresql@17/bin/psql`).
The target's Auth version must be the same as the live project's or newer:
the dump names every `auth` column, so an older Auth rejects it (a load
stopped on `column ... of relation "custom_oauth_providers" does not exist`
in the first restore test). A new Supabase project runs the newest Auth.
1. Get the newest file: the Backblaze web UI, or the b2 tool with a throwaway
   login cache and the master key read into the environment (never argv; the
   narrow key cannot download). Put the master key in the clipboard from Apple
   Passwords, then:
   ```
   d=$(mktemp -d); export B2_ACCOUNT_INFO="$d/info"
   export B2_APPLICATION_KEY_ID="<master key id>"; export B2_APPLICATION_KEY="$(pbpaste)"; pbcopy </dev/null
   b2 ls --long "b2://<bucket>/"
   b2 file download "b2://<bucket>/<file>" <local file>
   rm -rf "$d"; unset B2_ACCOUNT_INFO B2_APPLICATION_KEY B2_APPLICATION_KEY_ID
   ```
2. Put the private key from Apple Passwords in a file only you can read: copy
   it, then `(umask 077; pbpaste > ~/age-key.txt)`, then clear the clipboard with
   `pbcopy </dev/null`. Delete that file when done (`rm ~/age-key.txt`).
3. Rehearse on a fresh LOCAL stack first. Save any local test data you want
   to keep, then match Auth: `npx supabase services` lists local and linked
   versions; if `supabase/gotrue` differs, put the linked version (such as
   `v2.199.0`) in `supabase/.temp/gotrue-version` and run `npx supabase stop`
   and `npx supabase start`. Then `npx supabase db reset --local` (always
   `--local`: `--linked` would reset the live database). Stream the file
   straight into one transaction, so no plaintext dump lands on disk
   (`--single-transaction` only applies with `-c` or `-f`, hence the explicit
   `-f -`):
   ```
   age -d -i ~/age-key.txt <file>.age | gunzip \
     | /opt/homebrew/opt/postgresql@17/bin/psql --single-transaction -v ON_ERROR_STOP=1 \
         -c 'set session_replication_role = replica' -f - "<local db url>"
   ```
   It prints one `COPY <rows>` line per table (no `COMMIT` line). A failure
   rolls everything back and leaves nothing behind, so a failed load can
   simply be re-run. Check the row counts against live and sign in.
4. For a real disaster, do the same into a new or reset Supabase project after
   applying this repo's migrations (`npx supabase db push --linked`; the
   `maintenance-daily` cron job returns with the migrations). Sign-in sessions
   were not backed up, so everyone signs in again. Re-create by hand what the
   dump does not hold: the Vault secrets `health_token`, `cron_secret` and
   `functions_url`; the `reminders-daily` cron job; the Edge Function secrets;
   the Auth settings (Site URL, SMTP, providers); and redeploy the app.
5. Delete the key file, the downloaded `.age` file and any other plaintext
   afterwards.
