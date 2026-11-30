-- LOCAL ONLY (runs on `supabase db reset`, including CI). Production does
-- these steps by hand from docs/operations.md. Safe to run more than once.
-- NEVER run `supabase db push --include-seed`: it would write the local kong
-- URL and placeholder secret into production Vault.
--
-- The values below are non-secret local placeholders: functions_url is the
-- Edge Functions base URL as reached from inside the db container, and
-- cron_secret equals CRON_SECRET in supabase/functions/.env.example.

delete from vault.secrets where name in ('functions_url', 'cron_secret');
select vault.create_secret('http://kong:8000/functions/v1', 'functions_url');
select vault.create_secret('local-cron-secret-placeholder-0123456789abcdef', 'cron_secret');

-- cron.schedule upserts by job name. The command holds no URL and no secret:
-- both are read from Vault each time it runs. 16:00 UTC is 8 a.m. PST (D29).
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
