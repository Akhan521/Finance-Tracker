# D36. Schedule reminders with pg_cron and pg_net, and accept Supabase's grants on `net`: Decided (Aamir, 2026-11-29)

**Context.** Task 21 schedules the daily reminder run with `pg_cron`, which
calls the `daily` Edge Function through `pg_net` (D29, and the pattern
Supabase documents for scheduling Edge Functions). Enabling the extensions
fires Supabase's own event triggers, which run as `supabase_admin` and grant
the API roles (`anon`, `authenticated`) access:
- usage on schema `net`, execute on every `net` function (including
  `http_post`), and all privileges on `net.http_request_queue` and
  `net._http_response` through `PUBLIC`;
- execute on some `cron` functions through `PUBLIC`, but no usage on schema
  `cron`, so nothing in it is reachable.

Our migrations run as `postgres`, which owns none of these objects and cannot
revoke the grants, locally or on the hosted project. `net.http_post` runs with
its owner's rights, and the request queue briefly holds each outgoing request,
including the cron secret header, until pg_net sends it. So if `net` were ever
exposed through the API, anyone could make the database send web requests and
could read a queued cron secret. Keeping `net` unexposed is what makes this
safe.

**Decision.**
- Keep `pg_cron` + `pg_net`, and accept Supabase's grants on `net`.
- Prove the API cannot reach them, with db tests (`tests/db/cron.test.ts`):
  - `anon` and `authenticated` have no usage on schemas `cron` and `vault`;
  - `net` and `cron` are not among the API's exposed schemas (only `public`
    and `graphql_public` are);
  - real requests as a signed-out and a signed-in user are refused: REST calls
    to `net` and `cron` objects, and GraphQL lists none of them;
  - no function or view in `public` or `graphql_public` refers to `net` or
    `cron`, so nothing exposed can pass a call through.
- The live project doesn't read `supabase/config.toml`, so production gets the
  same proof by hand (`docs/operations.md`), checked before the migrations are
  pushed:
  - the Data API's exposed schemas are exactly `public` and `graphql_public`;
  - its extra search path is `public, extensions`, never `net` or `cron`
    (GraphQL shows every schema on that path that a role can use, so `net`
    there would offer `http_post` to anyone, even with REST still refusing);
  - outside requests to `net` and `cron` are refused, over REST and GraphQL.
- The job reads the function address and the cron secret from Vault when it
  runs, so the job's stored text holds neither.
- If a future change exposes another schema or adds a function that calls
  `net`, these tests fail.

**Why.** It's Supabase's documented way to call a function on a schedule, it
runs on time inside the database, and it needs no secret outside Supabase. The
grants can't be removed, but nothing outside the database can use them while
`net` stays unexposed, and the tests hold that line.

**Options ruled out.**
- **Revoking the grants in a migration:** not possible as `postgres`.
- **A GitHub Actions schedule instead of pg_cron:** no grants inside the
  database, but scheduled workflows can run an hour or more late or be
  skipped, switch off after 60 days with no repo activity, and the secret
  would live in GitHub.
- **pg_cron alone:** SQL can't send email, so it still needs the function.

**Changes.** None to earlier decisions; this adds detail to D29's run.
