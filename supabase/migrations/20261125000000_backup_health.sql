-- Backups are health-checked (Task 24). The weekly backup script records each
-- run with record_job_run('backup', ok, detail); the daily health check now
-- also requires a successful backup within the last 10 days.

-- The job check constraint is the column's auto-named job_runs_job_check.
alter table public.job_runs drop constraint job_runs_job_check;
alter table public.job_runs
  add constraint job_runs_job_check check (job in ('reminders', 'maintenance', 'backup'));

-- Same as the definition in the health migration, plus last_backup_ok_at and
-- the 10-day backup requirement. Every type is schema-qualified (D37).
create or replace function public.health_check(p_token pg_catalog.text)
returns pg_catalog.jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_secret pg_catalog.text;
  v_rem pg_catalog.timestamptz;
  v_mnt pg_catalog.timestamptz;
  v_bak pg_catalog.timestamptz;
  v_fail pg_catalog.int4;
begin
  select decrypted_secret into v_secret
    from vault.decrypted_secrets
   where name = 'health_token'
   limit 1;

  if p_token is null or v_secret is null or p_token <> v_secret then
    raise exception 'forbidden';
  end if;

  select max(finished_at) into v_rem
    from public.job_runs where job = 'reminders' and ok;
  select max(finished_at) into v_mnt
    from public.job_runs where job = 'maintenance' and ok;
  select max(finished_at) into v_bak
    from public.job_runs where job = 'backup' and ok;
  select count(*)::pg_catalog.int4 into v_fail
    from public.job_runs
   where ok is false and started_at > now() - interval '24 hours';

  return pg_catalog.jsonb_build_object(
    'ok', coalesce(v_rem > now() - interval '26 hours', false)
          and coalesce(v_mnt > now() - interval '26 hours', false)
          and coalesce(v_bak > now() - interval '10 days', false)
          and v_fail = 0,
    'last_reminders_ok_at', v_rem,
    'last_maintenance_ok_at', v_mnt,
    'last_backup_ok_at', v_bak,
    'failures_24h', v_fail
  );
end;
$$;

revoke execute on function public.health_check(pg_catalog.text) from public, authenticated;
grant execute on function public.health_check(pg_catalog.text) to anon;
