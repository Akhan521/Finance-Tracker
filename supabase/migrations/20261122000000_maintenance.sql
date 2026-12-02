-- Nightly upkeep and data retention (D12, D23, D29). One function does the
-- daily housekeeping and one pg_cron job runs it. The job calls SQL only (no
-- URL, no secret), so unlike the reminder job it belongs in a migration.
--
-- Steps, in order. Each runs in its own sub-block, so one failing step does
-- not stop the others, and a failure is recorded by step NAME only:
--   1. extend every live bill's entries to 12 months ahead
--   2. delete entries older than the scope's retention window
--      (payments and reminder claims go with them by cascade)
--   3. delete history older than the same windows
--   4. delete archived bills past their window that have no entries or history left
--   5. delete sign-in sessions older than 30 days (D23)
--   6. delete invites that ended over 30 days ago, and job_runs over 90 days old
--   7. record the run
--
-- A window is the household's retention_months for household data and the
-- owner's profile retention_months for personal data. A null window means
-- "never delete", and make_interval is strict, so a null window makes every
-- comparison null and deletes nothing.

-- archived_at is client-writable, and step 4 trusts it. This guard makes it
-- the server's clock: archiving stamps now() whatever the client sent, an
-- already archived bill keeps its original date, and restoring (null) works.
create function public.bills_archived_at_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.archived_at is null and new.archived_at is not null then
    new.archived_at := now();
  elsif old.archived_at is not null and new.archived_at is not null then
    new.archived_at := old.archived_at;
  end if;
  return new;
end;
$$;

create trigger bills_archived_at_guard
  before update of archived_at on public.bills
  for each row execute function public.bills_archived_at_guard();

revoke execute on function public.bills_archived_at_guard()
  from public, anon, authenticated, service_role;

create function public.run_maintenance()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_failed text[] := '{}';
  v_n_entries int := 0;
  v_n_history int := 0;
  v_n_bills int := 0;
  v_n_sessions int := 0;
  v_n_invites int := 0;
  v_n_runs int := 0;
  v_n int;
  v_extended text := 'ok';
begin
  -- 1. Extend entries.
  begin
    perform public.extend_entries();
  exception when others then
    v_extended := 'failed';
    v_failed := array_append(v_failed, 'extended');
  end;

  -- 2. Entries (and, by cascade, payments and reminder claims) past the window.
  begin
    delete from public.entries e
    using public.bills b
    where b.id = e.bill_id
      and e.due_date < public.scope_today(b.household_id, b.owner_id) - make_interval(months => (
        case when b.household_id is not null
          then (select h.retention_months from public.households h where h.id = b.household_id)
          else (select p.retention_months from public.profiles p where p.id = b.owner_id)
        end));
    get diagnostics v_n = row_count;
    v_n_entries := v_n;
  exception when others then
    v_failed := array_append(v_failed, 'entries');
  end;

  -- 3. History past the window.
  begin
    delete from public.history x
    where x.created_at < now() - make_interval(months => (
      case when x.household_id is not null
        then (select h.retention_months from public.households h where h.id = x.household_id)
        else (select p.retention_months from public.profiles p where p.id = x.owner_id)
      end));
    get diagnostics v_n = row_count;
    v_n_history := v_n;
  exception when others then
    v_failed := array_append(v_failed, 'history');
  end;

  -- 4. Archived bills past the window with nothing left under them.
  begin
    delete from public.bills b
    where b.archived_at is not null
      and b.archived_at < now() - make_interval(months => (
        case when b.household_id is not null
          then (select h.retention_months from public.households h where h.id = b.household_id)
          else (select p.retention_months from public.profiles p where p.id = b.owner_id)
        end))
      and not exists (select 1 from public.entries e where e.bill_id = b.id)
      -- Deleting a bill cascades to its history. Step 3 already removed history
      -- past the window, so any row left here is in-window and must be kept.
      and not exists (select 1 from public.history x where x.bill_id = b.id);
    get diagnostics v_n = row_count;
    v_n_bills := v_n;
  exception when others then
    v_failed := array_append(v_failed, 'bills');
  end;

  -- 5. Sessions older than 30 days (this revokes their refresh tokens, D23).
  begin
    delete from auth.sessions where created_at < now() - interval '30 days';
    get diagnostics v_n = row_count;
    v_n_sessions := v_n;
  exception when others then
    v_failed := array_append(v_failed, 'sessions');
  end;

  -- 6. Invites that ended over 30 days ago; job_runs older than 90 days.
  -- Two sub-blocks, so a failure names the half that failed.
  begin
    delete from public.invites i
    where i.accepted_at < now() - interval '30 days'
       or i.cancelled_at < now() - interval '30 days'
       or i.expires_at < now() - interval '30 days';
    get diagnostics v_n = row_count;
    v_n_invites := v_n;
  exception when others then
    v_failed := array_append(v_failed, 'invites');
  end;

  begin
    delete from public.job_runs where started_at < now() - interval '90 days';
    get diagnostics v_n = row_count;
    v_n_runs := v_n;
  exception when others then
    v_failed := array_append(v_failed, 'job_runs');
  end;

  -- 7. Record the run: counts and failed step names only, never ids, names,
  -- emails or error text. A failure here is not caught, so it surfaces in the
  -- scheduler's own log.
  perform public.record_job_run(
    'maintenance',
    cardinality(v_failed) = 0,
    format('extended=%s entries=%s history=%s bills=%s sessions=%s invites=%s job_runs=%s failed=%s',
      v_extended, v_n_entries, v_n_history, v_n_bills, v_n_sessions, v_n_invites, v_n_runs,
      case when cardinality(v_failed) = 0 then 'none' else array_to_string(v_failed, ',') end)
  );
end;
$$;

-- Only the owner (postgres, through pg_cron) runs it. Revoked from every API
-- role explicitly: nothing here relies on default privileges.
revoke execute on function public.run_maintenance()
  from public, anon, authenticated, service_role;

-- Idempotent by name: scheduling again replaces the job.
select cron.schedule('maintenance-daily', '15 9 * * *', $$select public.run_maintenance()$$);
