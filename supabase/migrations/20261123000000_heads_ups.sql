-- Heads-up claims before old data is removed (D12). The daily Edge Function
-- calls claim_heads_ups with the service key, emails what it claimed, and
-- calls release_heads_up if a send fails so the next run claims it again.
--
-- A scope is a household (its data) or a person (their personal data). Each
-- has a window (retention_months, null = never delete) and heads_up_sent_at,
-- which doubles as the claim. A scope qualifies when any of its entries
-- (archived bills included) is within one month of passing the window or
-- already past it. That agrees with run_maintenance, which deletes entries
-- with due_date < scope_today - window.

-- Claims every qualifying scope and returns one row per recipient. The claim
-- is ONE statement: each UPDATE ... WHERE heads_up_sent_at IS NULL takes the
-- row lock, so under READ COMMITTED a concurrent run waits, re-checks the
-- condition, finds it no longer null, and skips the row. Only one run ever
-- claims a scope.
--
-- Returns only what the email needs: no bill names, amounts, last 4, nicknames
-- or pay links. household_id lets the caller release a household claim.
create function public.claim_heads_ups(p_now timestamptz)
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
       and exists (
         select 1
           from public.bills b
           join public.entries e on e.bill_id = b.id
          where b.household_id = h.id
            and e.due_date < public.scope_today(h.id, null)
                             - make_interval(months => h.retention_months) + interval '1 month')
    returning h.id, h.name, h.retention_months
  ),
  claimed_p as (
    update public.profiles p
       set heads_up_sent_at = p_now
     where p.heads_up_sent_at is null
       and p.retention_months is not null
       and exists (
         select 1
           from public.bills b
           join public.entries e on e.bill_id = b.id
          where b.owner_id = p.id
            and e.due_date < public.scope_today(null, p.id)
                             - make_interval(months => p.retention_months) + interval '1 month')
    returning p.id, p.retention_months
  ),
  rows_h as (
    select ch.id as hid, ch.name as hname,
           date_trunc('month', min(e.due_date))::date as rmonth
      from claimed_h ch
      join public.bills b on b.household_id = ch.id
      join public.entries e on e.bill_id = b.id
     where e.due_date < public.scope_today(ch.id, null)
                        - make_interval(months => ch.retention_months) + interval '1 month'
     group by ch.id, ch.name
  ),
  rows_p as (
    select cp.id as pid,
           date_trunc('month', min(e.due_date))::date as rmonth
      from claimed_p cp
      join public.bills b on b.owner_id = cp.id
      join public.entries e on e.bill_id = b.id
     where e.due_date < public.scope_today(null, cp.id)
                        - make_interval(months => cp.retention_months) + interval '1 month'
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

-- Gives back one scope's claim (a failed send) so the next run claims it
-- again. Exactly one of the two ids must be given.
create function public.release_heads_up(p_household uuid, p_profile uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (p_household is null) = (p_profile is null) then
    raise exception 'bad_release';
  end if;
  if p_household is not null then
    update public.households h set heads_up_sent_at = null where h.id = p_household;
  else
    update public.profiles p set heads_up_sent_at = null where p.id = p_profile;
  end if;
end;
$$;

-- Changing a window starts a new heads-up cycle. Plain trigger functions (not
-- definer): they only touch the row being written. They coexist with the
-- time zone and owner-rule triggers, which fire on other columns or events.
create function public.households_reset_heads_up()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.retention_months is distinct from old.retention_months then
    new.heads_up_sent_at := null;
  end if;
  return new;
end;
$$;

create trigger households_reset_heads_up
  before update of retention_months on public.households
  for each row execute function public.households_reset_heads_up();

create function public.profiles_reset_heads_up()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.retention_months is distinct from old.retention_months then
    new.heads_up_sent_at := null;
  end if;
  return new;
end;
$$;

create trigger profiles_reset_heads_up
  before update of retention_months on public.profiles
  for each row execute function public.profiles_reset_heads_up();

revoke execute on function
  public.households_reset_heads_up(), public.profiles_reset_heads_up()
  from public, anon, authenticated, service_role;

revoke execute on function
  public.claim_heads_ups(timestamptz), public.release_heads_up(uuid, uuid)
  from public, anon, authenticated;
grant execute on function
  public.claim_heads_ups(timestamptz), public.release_heads_up(uuid, uuid)
  to service_role;
