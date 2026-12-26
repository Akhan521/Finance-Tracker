# Verify-early results

One section per check from design §11 and the plan's Phase 1. Values that
identify the live deployment (project ref, URLs, the sender address, family
emails) are never written here (D32); placeholders like `<project-ref>` stand
in for them.

## V1: Gmail SMTP from Supabase Auth and from an Edge Function

**Date:** 2026-11-05 · **Result: pass**

**What was done**
- Aamir created the dedicated Gmail sender (2-Step Verification on, app
  password "Supabase") and Supabase project A (Free plan, 2FA on the
  account), and linked the repo with `npx supabase link`.
- Auth SMTP set in the dashboard: `smtp.gmail.com`, port 465, sender name
  "Bills", minimum interval per user 60 s, email rate limit 10 an hour (D32).
- The Magic Link and Confirm Signup templates use `supabase/templates/code.html`,
  subject "Your Bills sign-in code".
- Auth test: `signInWithOtp({ email, options: { shouldCreateUser: false } })`
  with the publishable key, for Aamir's personal address (added as a user in
  the dashboard).
- Edge Function test: a temporary `smtp-check` function, gated by an
  `x-check-secret` header and deployed with `--no-verify-jwt`, called
  `sendEmail` from `supabase/functions/_shared/email.ts`. SMTP values were
  set with `npx supabase secrets set --env-file <file outside the repo>`.
  The function, its folder, and `CHECK_SECRET` were deleted afterwards.

**Results**
- **Auth email:** delivered in under a minute, to the inbox (not spam), from
  "Bills", with the code and no link.
- **Edge Function email:** port **465** (implicit TLS) works from Edge
  Functions. The send returned in 1.4 s, and the email reached the inbox
  within the same minute.
- **The function's gate held:** no secret → 401, wrong secret → 401,
  GET → 405, two recipients in `to` → 400.
- **Gmail's sending limit** (checked 2026-11-05 on
  [Limits for sending & getting mail](https://support.google.com/mail/answer/22839)):
  more than 500 emails a day, or more than 500 recipients in one email,
  triggers an error. Sending works again "within 1 to 24 hours." The page
  says nothing different for SMTP or app passwords. The household's volume
  is far below this.

**What this changes**
- **Hosted Auth doesn't use `supabase/config.toml`.** The first live code had
  **8 digits**, and the expiry was the hosted default. Both were fixed in the
  dashboard (Email OTP length 6, expiry 600 s). Every Auth setting in
  `config.toml` must be checked by hand on the live project; this belongs in
  the production settings checklist in `docs/operations.md`.
- **Edge Functions that import `_shared/email.ts` need their own
  `deno.json`** (`{"imports":{},"nodeModulesDir":"none"}`). Without it, Deno
  finds the repo's root `package.json` and refuses `npm:nodemailer@10`.
- **Deploys can bundle on Supabase's side** with `--use-api`, so Docker
  isn't needed to deploy.
- The dashboard warns that Gmail is meant for personal mail and delivery may
  suffer. Accepted (D17, D20); both test emails reached the inbox.
- The Invite, Change email, Reset password, and Reauthentication templates
  still have Supabase's default links. V3 makes them code-only.

## V3: OTP expiry, rate limits, and session cleanup

**Date:** 2026-11-05 · **Result: pass**

**What was done**
- Project A's Auth settings were set and checked by hand to match
  `supabase/config.toml`. Each one is now in the production settings
  checklist in `docs/operations.md`.
- The other four Auth email templates (Invite user, Change email address,
  Reset password, Reauthentication) were made code-only too, so no Auth
  email carries a link (D18). `config.toml` mirrors all six.
- Tests used `signInWithOtp` and `verifyOtp` with the publishable key against
  Aamir's personal address. After the one successful sign-in, the session
  was ended with a global sign-out.

**Results**
- **Expiry:** a code entered 11 min 22 s after it was sent was rejected
  (`403 otp_expired`). A fresh code entered about 1.5 minutes after it was
  sent signed in.
- **Single use:** entering the same code again a second later was rejected
  (`403 otp_expired`).
- **Request rate:** a second code requested 7 s after the first was refused
  (`429 over_email_send_rate_limit`, "only request this after 53 seconds"),
  and no second email arrived.
- **Guess rate:** 35 wrong codes in 5 seconds from one machine: 29 rejected
  with `403 otp_expired`, then `429 over_request_rate_limit` from attempt 30
  (3 code checks had run in the 2 minutes before). That matches the
  default of about **30 code checks per 5 minutes per IP**.
  - The limit is **per IP, not per email**. With a 10-minute code, one IP
    gets at most **~60 guesses per code**, against 1,000,000 possible codes.
  - A wrong code gets the same error as an expired one, so a guesser can't
    tell them apart.
- **Permissions for later tasks** (SQL editor, as `postgres`):
  - `select` on `auth.sessions` and `delete from auth.sessions where false`
    both ran without error. Task 22's 30-day session cleanup works as
    planned, so the D23 fallback isn't needed.
  - `rolbypassrls` is `true`, so `postgres` can grant `BYPASSRLS` to the
    backup role (Task 24).

**What this changes**
- Nothing in the plan. The guess limit is Supabase's default; Turnstile
  CAPTCHA stays the fallback if abuse ever appears (D32).

## V4: The app installs to the iPhone home screen, and codes work inside it

**Date:** 2026-12-09 PT · **Result: pass** (four findings, fixed and rechecked
the same evening)

**What was done**
- Aamir opened the live app in Safari on his iPhone (iOS 26), added it to the
  home screen (with "Open as Web App" on) and used it from the icon.
- He signed in with a code using the phone alone: send the code, switch to the
  mail app, come back through the app switcher, enter it.
- He closed the app fully in the app switcher and reopened it, then looked
  around Home, the chart view, Settings, Household and New bill (with the
  keyboard open). Last, he signed in once in Safari on his Mac.

**Results**
- **Install:** the app's own cream icon, and it opens full screen with no
  Safari bars; nothing sits under the clock or the notch.
- **Codes:** the app stays on the code step after switching to the mail app
  and back, and iOS offers the code above the keyboard, so signing in is one
  tap. An installed app keeps its own storage, so it needs its own sign-in.
- **Staying signed in:** still signed in after a full close and reopen.
- **No zoom** when tapping a text field. Mac Safari signs in and lands on the
  calendar.

**Findings (all fixed, deployed and rechecked on the iPhone)**
- **Signing out left the address on that page,** so the next sign-in landed on
  Settings (or would have landed on Delete account). While nobody is signed
  in, the address now goes back to the front page.
- **iOS drew the Settings gear as a colour emoji.** It now asks for the plain
  text symbol.
- **iOS offered to autofill a contact (Aamir's own name) into the bill title,**
  even with autocomplete off, because the field said "name". The bill title
  now reads "e.g. Rent" and the new household field "e.g. Home".
- **The focus box on the bill title was heavy.** That field now shows focus as
  a thicker blue underline.

**What this changes**
- **Keep the word "name" out of labels and placeholders of fields that are not
  a person's name:** iOS uses it to offer contact autofill.
- **Symbols that iOS can draw as emoji need the text-style marker (U+FE0E).**
  The plain checkmarks the app uses are not affected.

## V5: The invite-only gate sends nothing to unknown emails

**Date:** 2026-11-06 · **Result: pass**

**What was done**
- Migration `sign_up_gate` added `public.approved_emails` (RLS on, no
  policies, no client grants) and `public.hook_before_user_created`. The hook
  lowercases and trims the email, allows it only if it's on the list, and
  rejects everything else, including a missing or blank email, with `403
  Signups not allowed`. Only `supabase_auth_admin` can execute it.
- Locally, `tests/security/sign-up-gate.test.ts` (8 tests) runs against the
  local stack with the hook on in `config.toml`.
- On project A: `npx supabase db push --linked`. Aamir's address was added to
  `approved_emails` in the SQL editor, and the Before User Created hook was
  enabled under Authentication → Auth Hooks (Postgres,
  `public.hook_before_user_created`).

**Results**
- **Locally:** all 8 tests pass. All failed before the migration.
  - An unknown email is refused with 403, gets no email, and gets no
    account. So does a password `signUp`.
  - Approved emails and existing accounts get a code. Case doesn't matter.
  - Clients can't call the hook (`42501`) or read `approved_emails`.
- **On project A:**
  - A code request for an unapproved `+test` alias of Aamir's inbox, and a
    password sign-up for a `+test2` alias, were both refused with `403
    Signups not allowed`. No email arrived after more than 5 minutes, and
    no user was created.
  - After an `+approved` alias was added to the list, its code request was
    accepted and the code reached the inbox within the same minute. The test
    user and list entry were deleted afterwards.

**What this changes**
- **D23's fallback isn't needed.** The hook keeps unknown emails from
  getting anything.
- **Admin `createUser` (secret key) skips the hook.** That isn't a client
  path, but anything that creates users with the secret key (the invite
  function, any server code) must check the invite list itself.
- **Auth rejects an email with spaces around it as malformed,** before the
  hook runs. The sign-in screen (Task 11) must trim and lowercase the email
  before sending it.
- The hook is on in the dashboard and in `config.toml`. Add it to the
  production settings checklist.

## Restore test: a real weekly backup loads and signs in (Task 24)

**Date:** 2026-12-07 PT · **Result: pass** (on the second attempt)

**What was done**
- Go-live first: the `backup_health` migration was pushed to live, then Aamir
  ran `scripts/weekly-backup.sh --check` (all OK, including the verified
  database certificate) and the first backup by hand. Each run dumped,
  uploaded, checked the upload and recorded itself in `job_runs`. The daily
  health run, started by hand, was green with `last_backup_ok_at` set.
- The weekly `launchd` job was installed and started once with
  `launchctl kickstart`. It ran the same steps with no Keychain prompt, so
  the scheduled path works, not only Terminal.
- Aamir downloaded that newest file from the Backblaze web UI, decrypted it
  with his private key and streamed it into an empty LOCAL database in one
  transaction (`operations.md`, Restore). The key never left his Terminal.
  The local test data was saved first and put back afterwards.

**Results**
- **First attempt: rolled back.** `age` and `gunzip` worked, but `psql`
  stopped on the first `auth` table: live Auth (v2.199.0) had added columns
  that the local Auth (v2.197.0) lacked. The table was empty, but `pg_dump`
  names every column. One transaction meant nothing was left behind.
  Pointing the local stack at the live Auth version fixed it.
- **Second attempt: pass.** Every restored table's row count equalled
  live, except `job_runs`, one short as expected (the dump is taken just
  before the run records itself). The live sign-in tables came back empty, as
  designed (D26). The restored account signed in locally with a fresh code
  and saw its household, bills and categories through row-level security.

**What this changes**
- **A restore target needs the same Auth version as live, or newer.** The
  Restore section now checks this first. A new Supabase project after a
  disaster runs the newest Auth, so only local rehearsals need the step.
- **Backups, the restore and the alarm are proven end to end.** A missed
  backup turns the health check red after 10 days.

## First live reminder email, pay sheet and archive (Task 25)

**Date:** 2026-12-15 PT · **Result: pass**

**What was done**
- On Dec 14, Claude added a one-time $1 personal bill, "Reminder check", due
  Dec 16, from Aamir's signed-in browser by tapping the 16th on the calendar.
  Aamir's "My bills" reminders were on with the first reminder 7 days ahead.
- The scheduled 8 AM PT reminder run on Dec 15 was left to send it. Claude
  checked the run on live and found the email in Aamir's inbox (searching
  only for the Bills sender), then marked the bill paid on the live pay sheet
  and archived it.

**Results**
- **The run sent one email with no failures** and recorded one "coming up"
  reminder for the bill.
- **The email arrived at 8:00 AM PT** in the inbox (not spam), from "Bills":
  subject "Bills: 1 reminder for today", body "Due Dec 16: Reminder check,
  $1", the app's link, and "Turn reminders off in Settings."
- **Marking it paid** turned the day sage, moved the totals to $1 paid and $0
  left, and recorded the payment with the date and Aamir's name.
- **Archiving it** removed it from the calendar (restorable under Archived
  bills). Archived and paid, it sent no due-day email the next day.

**What this changes**
- **The core loop is proven on live:** add a bill, get a reminder email, mark
  it paid. Household bills follow the same path once the household reminders
  are turned on.

## Pause watch: the free project never paused (D31, Task 25)

**Date:** 2026-12-25 PT · **Result: pass**

D31 dropped an early pause test in favour of watching the live project for
its first 3 weeks. It was watched for more than five:
- The daily health check (the keep-alive) made 37 scheduled runs from Nov 18
  to Dec 25, all green.
- The reminder job ran successfully every day from Dec 1 to Dec 25 (25 of 25
  days), nightly upkeep every night since Dec 4, and 4 weekly backups
  succeeded; no job run has ever failed. A paused project runs none of these.
- No pause warning was reported.

**What this changes:** nothing; the keep-alive (D27) works as designed.

