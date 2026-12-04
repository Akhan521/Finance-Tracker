-- The 30-day heads-up gate (D12). The heads-up promises about a month of
-- notice before data is removed, so deletion now waits for it. Two functions
-- are replaced (same signatures and return shapes, so callers and generated
-- types do not change); the earlier migrations stay as they were.
--
-- run_maintenance: steps 2 (entries), 3 (history) and 4 (archived bills) only
-- delete a scope's past-window data once that scope's heads_up_sent_at is set
-- and more than 30 days old. Household data (household_id rows) is gated on
-- households.heads_up_sent_at, personal data (owner_id rows) on that
-- profile's heads_up_sent_at. Never sent (null) means nothing is deleted.
-- Changing a window clears the stamp, which pauses deletion until a new
-- heads-up has been sent. Steps 1, 5, 6 and 7 are unchanged.
--
-- claim_heads_ups: a scope now also qualifies on history, since step 3
-- deletes history. removal_month is the month of the oldest qualifying entry
-- due_date or qualifying history row (its created_at as a date in the scope's
-- time zone).

create or replace function public.run_maintenance()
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

  -- 2. Entries (and, by cascade, payments and reminder claims) past the window,
  -- once the scope's heads-up is more than 30 days old.
  begin
    delete from public.entries e
    using public.bills b
    where b.id = e.bill_id
      and e.due_date < public.scope_today(b.household_id, b.owner_id) - make_interval(months => (
        case when b.household_id is not null
          then (select h.retention_months from public.households h where h.id = b.household_id)
          else (select p.retention_months from public.profiles p where p.id = b.owner_id)
        end))
      and coalesce((
        case when b.household_id is not null
          then (select h.heads_up_sent_at from public.households h where h.id = b.household_id)
          else (select p.heads_up_sent_at from public.profiles p where p.id = b.owner_id)
        end) < now() - interval '30 days', false);
    get diagnostics v_n = row_count;
    v_n_entries := v_n;
  exception when others then
    v_failed := array_append(v_failed, 'entries');
  end;

  -- 3. History past the window, gated the same way.
  begin
    delete from public.history x
    where x.created_at < now() - make_interval(months => (
      case when x.household_id is not null
        then (select h.retention_months from public.households h where h.id = x.household_id)
        else (select p.retention_months from public.profiles p where p.id = x.owner_id)
      end))
      and coalesce((
        case when x.household_id is not null
          then (select h.heads_up_sent_at from public.households h where h.id = x.household_id)
          else (select p.heads_up_sent_at from public.profiles p where p.id = x.owner_id)
        end) < now() - interval '30 days', false);
    get diagnostics v_n = row_count;
    v_n_history := v_n;
  exception when others then
    v_failed := array_append(v_failed, 'history');
  end;

  -- 4. Archived bills past the window with nothing left under them, gated the
  -- same way.
  begin
    delete from public.bills b
    where b.archived_at is not null
      and b.archived_at < now() - make_interval(months => (
        case when b.household_id is not null
          then (select h.retention_months from public.households h where h.id = b.household_id)
          else (select p.retention_months from public.profiles p where p.id = b.owner_id)
        end))
      and coalesce((
        case when b.household_id is not null
          then (select h.heads_up_sent_at from public.households h where h.id = b.household_id)
          else (select p.heads_up_sent_at from public.profiles p where p.id = b.owner_id)
        end) < now() - interval '30 days', false)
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

-- Only the owner (postgres, through pg_cron) runs it. Restated: nothing here
-- relies on the earlier migration or on default privileges.
revoke execute on function public.run_maintenance()
  from public, anon, authenticated, service_role;

-- Same claim as before, plus history. The claim stays ONE statement (see the
-- earlier migration): each UPDATE ... WHERE heads_up_sent_at IS NULL takes the
-- row lock, so only one concurrent run claims a scope.
create or replace function public.claim_heads_ups(p_now timestamptz)
returns table (
  profile_id uuid,
  email text,
  scope text,
  household_name text,
  removal_month date,
  household_id uuid
)
language sql
security definer
set search_path = ''
as $$
  with claimed_h as (
    update public.households h
       set heads_up_sent_at = p_now
     where h.heads_up_sent_at is null
       and h.retention_months is not null
       and (
         exists (
           select 1
             from public.bills b
             join public.entries e on e.bill_id = b.id
            where b.household_id = h.id
              and e.due_date < public.scope_today(h.id, null)
                               - make_interval(months => h.retention_months) + interval '1 month')
         or exists (
           select 1
             from public.history x
            where x.household_id = h.id
              and x.created_at < now() - make_interval(months => h.retention_months) + interval '1 month')
       )
    returning h.id, h.name, h.retention_months, h.time_zone
  ),
  claimed_p as (
    update public.profiles p
       set heads_up_sent_at = p_now
     where p.heads_up_sent_at is null
       and p.retention_months is not null
       and (
         exists (
           select 1
             from public.bills b
             join public.entries e on e.bill_id = b.id
            where b.owner_id = p.id
              and e.due_date < public.scope_today(null, p.id)
                               - make_interval(months => p.retention_months) + interval '1 month')
         or exists (
           select 1
             from public.history x
            where x.owner_id = p.id
              and x.created_at < now() - make_interval(months => p.retention_months) + interval '1 month')
       )
    returning p.id, p.retention_months, p.time_zone
  ),
  rows_h as (
    select ch.id as hid, ch.name as hname,
           date_trunc('month', min(q.d))::date as rmonth
      from claimed_h ch
      cross join lateral (
        select e.due_date as d
          from public.bills b
          join public.entries e on e.bill_id = b.id
         where b.household_id = ch.id
           and e.due_date < public.scope_today(ch.id, null)
                            - make_interval(months => ch.retention_months) + interval '1 month'
        union all
        select (x.created_at at time zone ch.time_zone)::date as d
          from public.history x
         where x.household_id = ch.id
           and x.created_at < now() - make_interval(months => ch.retention_months) + interval '1 month'
      ) q
     group by ch.id, ch.name
  ),
  rows_p as (
    select cp.id as pid,
           date_trunc('month', min(q.d))::date as rmonth
      from claimed_p cp
      cross join lateral (
        select e.due_date as d
          from public.bills b
          join public.entries e on e.bill_id = b.id
         where b.owner_id = cp.id
           and e.due_date < public.scope_today(null, cp.id)
                            - make_interval(months => cp.retention_months) + interval '1 month'
        union all
        select (x.created_at at time zone coalesce(cp.time_zone, 'UTC'))::date as d
          from public.history x
         where x.owner_id = cp.id
           and x.created_at < now() - make_interval(months => cp.retention_months) + interval '1 month'
      ) q
     group by cp.id
  )
  select m.profile_id, u.email::text, 'household'::text, r.hname, r.rmonth, r.hid
    from rows_h r
    join public.memberships m on m.household_id = r.hid and m.role = 'owner'
    join auth.users u on u.id = m.profile_id
  union all
  select r.pid, u.email::text, 'personal'::text, null::text, r.rmonth, null::uuid
    from rows_p r
    join auth.users u on u.id = r.pid
  order by 1, 3;
$$;

-- Restated: revoke from the API roles, explicit grant to service_role.
revoke execute on function public.claim_heads_ups(timestamptz)
  from public, anon, authenticated;
grant execute on function public.claim_heads_ups(timestamptz)
  to service_role;
