# Bills: a household bill tracker

A small web app that keeps a household from losing track of bills. It shows
each month as a calendar, marks every bill paid, overdue or upcoming, totals
what's paid, overdue and left, and emails a reminder before a bill is due.
Household bills are shared with everyone in the household; personal bills stay
private to their owner.

It's built for one family and runs on free plans. It installs to an iPhone's
home screen, sign-in is by a 6-digit emailed code (no passwords), and it is
invite-only: an owner invites people by email.

## How it's built

- **App:** React and TypeScript with Vite, as an installable web app. Data
  comes through TanStack Query; nothing about bills is cached on the device.
- **Backend:** Supabase. Postgres row-level security is the security
  boundary, Supabase Auth sends the sign-in codes behind an invite-only hook,
  three Edge Functions (Deno) handle invites, account deletion and the daily
  reminder run, and pg_cron schedules the daily jobs.
- **Hosting:** Cloudflare Workers static assets, with strict security headers.
- **Email:** a dedicated Gmail account sends sign-in codes, invites and
  reminders.
- **Safety nets:** a daily GitHub Action keeps the project awake and checks
  that the jobs ran; a weekly backup is encrypted with `age` and stored in a
  locked Backblaze B2 bucket. The restore steps have been tested.

The repo is public, so it never names the live app, its database or any
household data. Production settings live in git-ignored files and in
Supabase's own secrets.

## Running it locally

You need Node 26, Docker and Git. The Supabase CLI runs through `npx`.

```sh
npm ci
cp supabase/functions/.env.example supabase/functions/.env
npx supabase start        # local Postgres, Auth, Edge Functions and Mailpit
npx supabase db reset     # apply every migration and the seed
```

Create `.env.local` with the local stack's address and publishable key (shown
by `npx supabase status`):

```sh
VITE_SUPABASE_URL=http://127.0.0.1:54321
VITE_SUPABASE_PUBLISHABLE_KEY=<the local publishable key>
```

Then `npm run dev` and open http://localhost:5173. Sign-in codes arrive in
Mailpit at http://127.0.0.1:54324. Only approved or invited emails can sign
up; locally, approve one in Supabase Studio (http://127.0.0.1:54323, SQL
editor) or with `npx supabase db query --local`:
`insert into public.approved_emails (email) values ('you@example.com');`.

## Checks

```sh
npm test            # unit tests
npm run test:db     # database and security tests (needs the local stack)
npm run typecheck
npm run lint
```

CI runs all of them on every push.

## Deploying

Deploys use `npm run deploy`, which reads `.env.production.local` (never
committed), checks it, builds, scans the bundle for secrets and publishes. Run
`npm run deploy -- --check` first for a dry run. The full steps, the
production settings and the backup and restore runbooks are in
[`docs/operations.md`](docs/operations.md).

## Documentation

- [`docs/SNAPSHOT.md`](docs/SNAPSHOT.md): where the project stands now.
- [`docs/requirements.md`](docs/requirements.md): what the household needs.
- [`docs/design.md`](docs/design.md): the approved design.
- [`docs/decisions/`](docs/decisions/README.md): every decision and why, one
  file each.
- [`docs/operations.md`](docs/operations.md): accounts, secrets by name,
  deploys, backups and restores.
- [`docs/verify-early.md`](docs/verify-early.md): results of the checks run
  against the real services.
- [`docs/plan.md`](docs/plan.md) and [`docs/history.md`](docs/history.md): the
  original build plan and how the build went.

Setting up your own copy for another household isn't documented yet.
