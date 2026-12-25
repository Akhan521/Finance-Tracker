# Project Snapshot

**Last updated:** 2026-12-24 (session 32 check-in: Aamir's father joined as a member; his sister's invite is pending until Dec 25; still no household bills)

The short "where are we" page; paste it into a new session to pick up. The
background lives in its own files:
- What the household needs: [`requirements.md`](requirements.md).
- The approved design: [`design.md`](design.md) (dated updates mark where later
  decisions changed it).
- Every decision and why: [`decisions/`](decisions/), indexed in
  [`decisions/README.md`](decisions/README.md).
- How to run, deploy, back up and restore it: [`operations.md`](operations.md).
- Results of the live checks: [`verify-early.md`](verify-early.md).
- The original build plan: [`plan.md`](plan.md) (complete, kept as written).
- Session-by-session history and Claude's past calls: [`history.md`](history.md).

---

## Paste-in prompt for a new session

> I'm working on a household bill tracker in this repo
> (`~/Developer/finance-tracker`). It's built and live: v1, with Phase 5
> (Task 25, release) under way. Read `docs/SNAPSHOT.md`, then continue from
> "Next step". Record any new decision as `docs/decisions/NNN-short-slug.md`
> and add it to `docs/decisions/README.md`, commit in small separate commits,
> and at the end of the session update this snapshot and add a short entry to
> `docs/history.md`.

---

## What we're building

A tracker that keeps a household from losing track of bills: see when each
bill is due, whether it's paid, and how much is paid, overdue and left, with
email reminders. The problem is visibility, not money. Details in
[`requirements.md`](requirements.md).

## Where we are

- **Stage:** v1 is built and live. Phases 0 to 4 are complete; Phase 5 (Task
  25: production checklist, household acceptance, the 3-week pause watch,
  then "Mark v1 live") is under way. The checklist, a fresh-clone test run,
  V4 (the iPhone install) and the live invite test are done.
- **Live:** the app on Cloudflare Workers static assets (D35); Supabase for
  code sign-in with the invite-only hook, the database with row-level
  security, and three Edge Functions (`invite` v5, `delete-account` v4,
  `daily` v3); reminders every day at 8 AM PT and upkeep at 1:15 AM PT
  (pg_cron, D36); a daily GitHub health check (keep-alive and watchdog,
  often hours late, which its windows absorb); weekly encrypted backups from
  Aamir's Mac every Sunday at 10 AM PT (D37), with a tested restore.
- **Proven on live:** code sign-in (also inside the installed iPhone app),
  invites end to end, the first reminder email (Dec 15), the pay sheet and
  archiving, an unattended backup (Dec 13), and a restore from a real backup.
- **Household:** owners are Aamir and his mother; his brother and father are
  members (his father joined after the Dec 18 re-invite); his sister's
  re-sent invite is pending until Dec 25, about 9:20 PM PT. No household
  bills yet, and nobody has household reminders on.
- **Tests:** 757 unit and 337 db tests; CI runs both on every push.

## Decisions

39 decisions, D1 to D37, each in its own file. The index, with one line and a
status per decision, is [`decisions/README.md`](decisions/README.md).

## Facts about the household (from Aamir)

- Everyone uses iPhones. Laptops are macOS and Windows, but the app won't be
  used on Windows.
- **Nothing is on autopay, on purpose.** Members get paid at different times,
  and bills are paid by hand once the money is in place.
- Household bills (home, utilities, etc.) are paid from pooled funds and
  managed by the parents. Each person handles their own personal bills (credit
  cards, personal expenses).
- Most bills are steady (home, auto loans, utilities, car insurance). Credit
  cards vary: the minimum changes, and the amount paid depends on what can be
  put down.
- It must be flexible enough for any kind of bill, not just this household's.
- Aamir's experience: HTML, and small React apps (beginner to intermediate).
  No iOS experience. The goal is the best tool for the home, not learning or a
  portfolio piece.

## Open items

- **The `health_check` permission tidy-up:** revoke `service_role`'s leftover
  grant in the next migration that touches the function (harmless today;
  needs an opus review and a live push).
- **The Wrangler upgrade** (4.156 to the latest), in its own reviewed
  session; it also clears the `ws` audit findings. The other audit findings
  (the PWA plugin's `glob`/`minimatch`) wait for an upstream fix; none can be
  reached here.
- **Deploy script:** run the prompt-marker detection on raw output; never run
  the local preview and a deploy at the same time.
- **The same zero-rows `no_access` check for older writes.**
- **Aamir's call:** a per-inviter invite cap (the 20-a-day cap is per
  household; likely not needed for five people).
- **Optional:** move the pop-up sheets out of `HouseholdScreen.tsx` and
  `Settings.tsx` (the two largest screens) when they next change.
- Claude's calls from sessions 6 to 29 are mostly unreviewed by Aamir; they
  are listed in [`history.md`](history.md).

## Ruled out (and why)

- **Native iOS app for now:** it needs the $99/year Apple Developer Program.
- **Free Xcode installs:** they expire every 7 days and have no iCloud sync.
- **AltStore/SideStore:** hacky, no iCloud sync, 3-app limit.
- **App Store or TestFlight:** they still need the $99 program.
- **Browser-only storage:** iOS can wipe it, and it can't be shared.
- **Encrypting personal bills on the device:** a forgotten passphrase means
  permanent loss; deferred.
- **Home screen layouts:** a donut on top, and number tiles with a progress
  bar. The calendar won.
- **Counts above the calendar** (chips, big tiles, or a small donut): too
  cluttered, and they repeat the calendar colors.
- **A plain pie of paid/overdue/left:** it looked plain and repeated the
  calendar. Sized by dollars, a small overdue bill also became an invisible
  sliver.
- **Progress rings per category:** pretty, but they hide how big each
  category is.
- **Letting anyone remove anyone:** too lax. **A single admin:** a single
  point of failure. **Hard-coding "parents":** doesn't fit other households.
  The multi-owner role replaced all three.
- **Former members rejoining on their own:** anyone ever in the household
  could look again at will.
- **Keeping a deleted account's name on household history:** "delete" should
  mean gone.

## Next step

1. **Household acceptance (Task 25 step 3):** Aamir's sister still needs
   to sign in (her invite expires Dec 25; resend from Household if she
   misses it); the parents turn on
   Household bills reminders; the real household bills go in. For a week,
   reminder emails should arrive around 8 AM PT and stop once a bill is
   paid. Claude can check joins and the first household reminder run on
   live (counts and roles only). Then the 3-week pause watch (D31) and "Mark
   v1 live". Every app deploy: Aamir runs `npm run deploy -- --check` then
   `npm run deploy` in his own Terminal.
2. **Backups need nothing,** unless the watchdog emails (10 days without
   one). The log is `~/Library/Logs/bills-weekly-backup.log`.
3. **Watch the daily health Action.** A failure email from GitHub means
   look right away.
4. **Ask before every commit and every push.** About 7 commits per
   session, or whatever cap Aamir sets for the day.

## Working conventions

- Design taste: minimal, quiet, no repeated information, cream and pastels.
  Aamir prefers reacting to visual mockups for anything on screen.
- Docs live flat under `docs/` (`design.md`, `plan.md`, `history.md`,
  `decisions/`), not in nested skill-default folders. This snapshot holds
  only the current state; each session adds a short entry to `history.md`.
- Small, meaningful commits, including for planning docs. One decision per
  commit where practical.
- Each decision gets its own file, `docs/decisions/NNN-short-slug.md`, under
  a page long: context, decision, why, and the options ruled out. If a later
  decision changes an earlier one, add a short dated "Update" note to the
  earlier file instead of rewriting it. Add a row to
  `decisions/README.md` too.
- Commit as `Aamir Khan <aamirksfg@gmail.com>` (check `git config
  user.email` before the first commit of a session).
- Remote: `origin` → `https://github.com/Akhan521/Finance-Tracker.git`,
  branch `main`.
