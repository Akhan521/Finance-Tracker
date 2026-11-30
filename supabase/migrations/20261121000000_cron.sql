-- Scheduling (D29, Task 21c). Turns on the two extensions the daily reminder
-- run needs: pg_cron (the clock) and pg_net (the HTTP call to the daily Edge
-- Function). This migration holds NO job and NO Vault value: the job depends on
-- where the household is and on secrets, so it is created by hand from
-- docs/operations.md in production and by supabase/seed.sql locally.
--
-- Supabase's own event triggers grant API roles access to schema net (usage,
-- plus table and function privileges through PUBLIC) and EXECUTE on some cron
-- functions through PUBLIC. They run as supabase_admin, so postgres cannot
-- revoke them, and this migration does not try. What keeps clients out is that
-- the API exposes only public and graphql_public, and that no public function
-- calls net or cron. tests/db/cron.test.ts proves both (see
-- docs/decisions/036-pg-net-grants.md).

create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
