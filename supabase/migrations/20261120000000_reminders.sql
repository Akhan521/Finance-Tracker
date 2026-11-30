-- Daily reminder claims (D29). The daily Edge Function calls claim_reminders
-- with the service key, emails what it claimed, and calls release_reminders if
-- a send fails so the next day's run claims those reminders again.

-- One row per reminder ever claimed: a person gets each kind at most once per
-- entry. No policies, and every client privilege is revoked below (including
-- TRUNCATE, which bypasses RLS): only the functions below touch it.
create table public.reminder_sends (
  id bigint generated always as identity primary key,
  profile_id uuid not null references public.profiles (id) on delete cascade,
  entry_id uuid not null references public.entries (id) on delete cascade,
  kind text not null check (kind in ('lead', 'due', 'overdue')),
  local_date date not null,
  created_at timestamptz not null default now(),
  constraint reminder_sends_once unique (profile_id, entry_id, kind)
);
alter table public.reminder_sends enable row level security;
revoke all on public.reminder_sends from anon, authenticated;
revoke all on sequence public.reminder_sends_id_seq from anon, authenticated;
create index reminder_sends_profile_date_idx on public.reminder_sends (profile_id, local_date);
create index reminder_sends_entry_idx on public.reminder_sends (entry_id);

-- Claims every reminder due for p_now and returns only the rows this call
-- claimed. The claim is ONE statement (insert ... on conflict do nothing
-- returning), so two overlapping runs can never both get the same row.
--
-- A person has one effective time zone: their household's if they are a
-- member, else their profile's. Their local date uses it for household and
-- personal bills alike. "Not paid" is the shared status_rule, never a copy.
create function public.claim_reminders(p_now timestamptz)
returns table (
  profile_id uuid,
  email text,
  local_date date,
  entry_id uuid,
  kind text,
  bill_name text,
  due_date date,
  amount_cents bigint
)
language sql
security definer
set search_path = ''
as $$
  with person as (
    select p.id as pid, p.lead_days, p.remind_household, p.remind_personal,
           m.household_id as hid,
           (p_now at time zone coalesce(h.time_zone, p.time_zone))::date as today
      from public.profiles p
      left join public.memberships m on m.profile_id = p.id
      left join public.households h on h.id = m.household_id
     where p.remind_household or p.remind_personal
  ),
  cand as (
    select pr.pid, pr.today, e.id as eid, e.due_date as due, b.name as bname,
           greatest(t.target - t.paid, 0)::bigint as amount,
           case
             when e.due_date = pr.today then 'due'
             when e.due_date > pr.today and e.due_date - pr.today <= pr.lead_days then 'lead'
             when e.due_date < pr.today and pr.today - e.due_date <= 7 then 'overdue'
           end as k
      from person pr
      join public.bills b
        on b.archived_at is null
       and ((b.household_id is not null and b.household_id = pr.hid and pr.remind_household)
            or (b.owner_id = pr.pid and pr.remind_personal))
      join public.entries e
        on e.bill_id = b.id
       and e.due_date between pr.today - 7 and pr.today + pr.lead_days
      cross join lateral (
        select coalesce(sum(py.amount_cents), 0)::bigint as paid,
               (case when b.is_credit_card and e.minimum_cents is not null
                     then e.minimum_cents else e.expected_cents end)::bigint as target
          from public.payments py
         where py.entry_id = e.id
      ) t
     where public.status_rule(b.is_credit_card, e.minimum_cents, t.paid, e.due_date, pr.today) <> 'paid'
  ),
  claimed as (
    insert into public.reminder_sends (profile_id, entry_id, kind, local_date)
    select c.pid, c.eid, c.k, c.today
      from cand c
     where c.k is not null
     order by c.pid, c.eid, c.k
    on conflict (profile_id, entry_id, kind) do nothing
    returning reminder_sends.profile_id as pid, reminder_sends.entry_id as eid,
              reminder_sends.kind as k, reminder_sends.local_date as today
  )
  select cl.pid, u.email::text, cl.today, cl.eid, cl.k, c.bname, c.due, c.amount
    from claimed cl
    join cand c on c.pid = cl.pid and c.eid = cl.eid and c.k = cl.k
    join auth.users u on u.id = cl.pid
   order by cl.pid, c.due, c.bname;
$$;

-- Gives back specific claims (a failed send) so the next run claims them
-- again: only this person's rows for this local date whose (entry, kind) is
-- one of the zipped pairs. Claims an earlier same-day run already sent stay.
create function public.release_reminders(
  p_profile uuid, p_local_date date, p_entry_ids uuid[], p_kinds text[]
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_entry_ids is null or p_kinds is null
     or coalesce(cardinality(p_entry_ids), 0) <> coalesce(cardinality(p_kinds), 0) then
    raise exception 'bad_release';
  end if;
  delete from public.reminder_sends rs
   where rs.profile_id = p_profile and rs.local_date = p_local_date
     and (rs.entry_id, rs.kind) in (
       select z.e, z.k from unnest(p_entry_ids, p_kinds) as z(e, k));
end;
$$;

-- Logs one finished run. job_runs (health migration) limits the job names.
create function public.record_job_run(p_job text, p_ok boolean, p_detail text)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.job_runs (job, started_at, finished_at, ok, detail)
  values (p_job, now(), now(), p_ok, p_detail);
$$;

revoke execute on function
  public.claim_reminders(timestamptz), public.release_reminders(uuid, date, uuid[], text[]),
  public.record_job_run(text, boolean, text)
  from public, anon, authenticated;
grant execute on function
  public.claim_reminders(timestamptz), public.release_reminders(uuid, date, uuid[], text[]),
  public.record_job_run(text, boolean, text)
  to service_role;
