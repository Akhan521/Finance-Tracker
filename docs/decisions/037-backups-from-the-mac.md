# D37. Weekly backups run from Aamir's Mac, with no database login stored elsewhere: Decided (Aamir, 2026-12-05)

**Context.** D26 planned a weekly backup run by a GitHub Action, logging in as a
dedicated `backup_reader` role with `pg_read_all_data` and `BYPASSRLS`, using
`pg_dump`. Building it showed that on Supabase no stored database login can be
made safe enough to keep in GitHub:
- `pg_read_all_data` quietly grants usage on every schema. That reaches `cron`,
  lets the login delete the cron run log, and exposes the database's own
  password hashes and live sign-in secrets.
- Narrow grants don't work: Supabase owns the `auth` schema, and our `postgres`
  role can't pass on access to it, so a narrow login can't read the accounts a
  restore needs. A security definer export function got around that, but
  needed custom export and restore code, and review found a way for the caller
  to run code as `postgres` through temporary types (fixable by naming every
  type with its schema).
- The decisive problem: Supabase gives every role temporary-object rights and
  `TRIGGER` on `pg_net`'s tables (D36). Verified locally (rolled back): a
  narrow login could attach a temporary trigger to `pg_net`'s response table,
  and `pg_net`'s worker, which runs as `postgres`, would run it. So any direct
  database login can be turned into full control. Closing that would mean
  changing Supabase's own defaults on the live database.

**Decision.**
- **Backups run weekly from Aamir's Mac**, scheduled by macOS (`launchd`):
  Sunday morning, and on the next wake if the Mac was asleep.
- **Standard tools only:** PostgreSQL 17's own `pg_dump` (installed with
  Homebrew) dumps the data, `age` encrypts it to Aamir's public key, and
  Backblaze's tool uploads it to the locked bucket (D26) with the narrow key.
  Restores use `psql`.
- **Nothing new is stored outside the Mac.** The database connection string and
  the narrow Backblaze key live in the Mac's Keychain. No new database role is
  created, and nothing is stored in GitHub.
- **The live sign-in tables are left out of the dump** (D26), so a backup never
  holds working logins.
- **Each run records itself in `job_runs`,** and the health watchdog fails, and
  emails Aamir, when no backup has succeeded in 10 days.

**Why.** It adds no new way in: the Mac already holds the Supabase CLI login,
which can do more than the database password. It uses PostgreSQL's own proven
backup and restore tools, so there's no custom export or restore code to
maintain. And it needs no effort after a one-time setup. The cost is that
backups depend on the Mac being on now and then; the watchdog reports a gap.

**Options ruled out.**
- **A GitHub Action with a stored database login** (the plan, then narrow grants,
  then an export function): any direct login can be escalated through
  Supabase's `pg_net` defaults.
- **A Supabase Edge Function:** no stored login, but the most custom code
  (export, encryption library, upload, restore).
- **The Supabase CLI's `db dump` on the Mac:** it needs Docker running, which is
  heavy and interrupts unattended runs with update and sign-in prompts.
- **A backup run by hand each month:** depends on someone remembering.

**Rule learned.** A security definer function that any login role can call must
name every type with its schema (`pg_catalog.jsonb`, not `jsonb`):
`search_path = ''` keeps temporary functions out, but not temporary types.

**Changes.** D26 (where the backup runs and how it reads the data; the bucket,
Object Lock and encryption stay).
