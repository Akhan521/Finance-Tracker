import postgres from 'postgres';
import { describe, expect, test } from 'vitest';
import { addMember, anonClient, newBill, newHousehold, newUser, sql, type TestUser } from '../helpers/db.ts';

// 07:30Z on Jan 15 is still Jan 14 (11:30 PM) in Los Angeles (PST, UTC-8).
const NOW = '2030-01-15T07:30:00Z';
const LA_TODAY = '2030-01-14';
const COLUMNS = ['profile_id', 'email', 'local_date', 'entry_id', 'kind', 'bill_name', 'due_date', 'amount_cents'];

type Claim = {
  profile_id: string;
  email: string;
  local_date: Date | string;
  entry_id: string;
  kind: string;
  bill_name: string;
  due_date: Date | string;
  amount_cents: string | number | bigint;
};

const claim = async (now = NOW, q: typeof sql = sql) =>
  (await q`select * from public.claim_reminders(${now}::timestamptz)`) as unknown as Claim[];
const day = (d: Date | string) => (d instanceof Date ? d.toISOString().slice(0, 10) : d);
const mine = (rows: Claim[], ...users: TestUser[]) => rows.filter((r) => users.some((u) => u.id === r.profile_id));

function plusDays(base: string, n: number): string {
  const d = new Date(`${base}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * A bill whose schedule never generates entries near today (a one-time bill
 * anchored long ago), so each test stores exactly the entries it wants.
 */
async function billWithEntry(
  user: TestUser,
  scope: 'household' | 'personal',
  household: string | undefined,
  due: string,
  opts: { name?: string; cents?: number; archived?: boolean } = {},
): Promise<{ billId: string; entryId: string }> {
  const bill = await newBill(user, {
    scope,
    ...(household ? { household } : {}),
    name: opts.name ?? 'Electric',
    schedule: 'once',
    anchor: '2020-01-01',
  });
  const [e] = await sql`
    insert into public.entries (bill_id, due_date, expected_cents)
    values (${bill.id}, ${due}, ${opts.cents ?? 8600}) returning id`;
  if (opts.archived) {
    await sql`update public.bills set archived_at = now() where id = ${bill.id}`;
  }
  return { billId: bill.id, entryId: e!.id as string };
}

const setPrefs = (u: TestUser, p: { household?: boolean; personal?: boolean; lead?: number; tz?: string }) =>
  sql`update public.profiles set
        remind_household = coalesce(${p.household ?? null}::boolean, remind_household),
        remind_personal = coalesce(${p.personal ?? null}::boolean, remind_personal),
        lead_days = coalesce(${p.lead ?? null}::int, lead_days),
        time_zone = coalesce(${p.tz ?? null}::text, time_zone)
      where id = ${u.id}`;

async function household(): Promise<{ owner: TestUser; member: TestUser; h: string }> {
  const owner = await newUser();
  const member = await newUser();
  const h = await newHousehold(owner);
  await addMember(h, owner, member);
  return { owner, member, h };
}

describe('claim_reminders output', () => {
  test('returns exactly the interface columns and no last4, nickname, or pay_url', async () => {
    const { owner, h } = await household();
    await setPrefs(owner, { household: true });
    const { billId } = await billWithEntry(owner, 'household', h, LA_TODAY);
    await sql`update public.bills set nickname = 'secret', last4 = '4321', pay_url = 'https://pay.example/y' where id = ${billId}`;
    const rows = mine(await claim(), owner);
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]!)).toEqual(COLUMNS);
    expect(JSON.stringify(rows[0])).not.toMatch(/secret|4321|pay\.example/);
    expect(rows[0]!.email).toBe(owner.email);
    expect(rows[0]!.bill_name).toBe('Electric');
    expect(Number(rows[0]!.amount_cents)).toBe(8600);
  });
});

describe('claim_reminders rules', () => {
  test('a household bill reminds members with household reminders on, using their local date', async () => {
    const { owner, member, h } = await household();
    await setPrefs(owner, { household: true, tz: 'UTC' });
    await setPrefs(member, { household: false });
    const { entryId } = await billWithEntry(owner, 'household', h, LA_TODAY);
    const rows = mine(await claim(), owner, member);
    // The household's zone wins over the profile's UTC: it is still Jan 14.
    expect(rows).toHaveLength(1);
    expect(rows[0]!.profile_id).toBe(owner.id);
    expect(rows[0]!.entry_id).toBe(entryId);
    expect(rows[0]!.kind).toBe('due');
    expect(day(rows[0]!.local_date)).toBe(LA_TODAY);
    expect(day(rows[0]!.due_date)).toBe(LA_TODAY);
  });

  test('every member with household reminders on is reminded', async () => {
    const { owner, member, h } = await household();
    await setPrefs(owner, { household: true });
    await setPrefs(member, { household: true });
    await billWithEntry(owner, 'household', h, LA_TODAY);
    expect(mine(await claim(), owner, member).map((r) => r.profile_id).sort()).toEqual(
      [owner.id, member.id].sort(),
    );
  });

  test('a person outside any household uses their profile time zone', async () => {
    const u = await newUser();
    await setPrefs(u, { tz: 'Asia/Tokyo' });
    await billWithEntry(u, 'personal', undefined, '2030-01-15');
    // 20:00Z on Jan 14 is already 5 AM on Jan 15 in Tokyo.
    const rows = mine(await claim('2030-01-14T20:00:00Z'), u);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind).toBe('due');
    expect(day(rows[0]!.local_date)).toBe('2030-01-15');
  });

  test('a household member uses the household zone for their personal bills too', async () => {
    const { owner } = await household();
    await setPrefs(owner, { tz: 'Asia/Tokyo' });
    await billWithEntry(owner, 'personal', undefined, LA_TODAY);
    const rows = mine(await claim(), owner);
    expect(rows).toHaveLength(1);
    expect(day(rows[0]!.local_date)).toBe(LA_TODAY);
  });

  test('a lead reminder uses the person lead_days', async () => {
    const u = await newUser();
    await setPrefs(u, { lead: 3, tz: 'America/Los_Angeles' });
    const far = await billWithEntry(u, 'personal', undefined, plusDays(LA_TODAY, 4));
    const edge = await billWithEntry(u, 'personal', undefined, plusDays(LA_TODAY, 3));
    const near = await billWithEntry(u, 'personal', undefined, plusDays(LA_TODAY, 1));
    const rows = mine(await claim(), u);
    expect(rows.map((r) => r.entry_id).sort()).toEqual([edge.entryId, near.entryId].sort());
    expect(rows.every((r) => r.kind === 'lead')).toBe(true);
    expect(rows.some((r) => r.entry_id === far.entryId)).toBe(false);
  });

  test('due-day and overdue reminders cover 7 days after the due date, then stop', async () => {
    const u = await newUser();
    await setPrefs(u, { tz: 'America/Los_Angeles' });
    const due = await billWithEntry(u, 'personal', undefined, LA_TODAY);
    const d1 = await billWithEntry(u, 'personal', undefined, plusDays(LA_TODAY, -1));
    const d7 = await billWithEntry(u, 'personal', undefined, plusDays(LA_TODAY, -7));
    const d8 = await billWithEntry(u, 'personal', undefined, plusDays(LA_TODAY, -8));
    const rows = mine(await claim(), u);
    const kinds = Object.fromEntries(rows.map((r) => [r.entry_id, r.kind]));
    expect(kinds).toEqual({ [due.entryId]: 'due', [d1.entryId]: 'overdue', [d7.entryId]: 'overdue' });
    expect(d8.entryId in kinds).toBe(false);
  });

  test('paid entries and archived bills get nothing', async () => {
    const u = await newUser();
    await setPrefs(u, { tz: 'America/Los_Angeles' });
    const paid = await billWithEntry(u, 'personal', undefined, LA_TODAY);
    await sql`insert into public.payments (entry_id, amount_cents, paid_on) values (${paid.entryId}, 8600, ${LA_TODAY})`;
    await billWithEntry(u, 'personal', undefined, LA_TODAY, { archived: true });
    expect(mine(await claim(), u)).toEqual([]);
  });

  test('a partly paid credit card reminds for the remaining minimum, never below zero', async () => {
    const u = await newUser();
    await setPrefs(u, { tz: 'America/Los_Angeles' });
    const { billId, entryId } = await billWithEntry(u, 'personal', undefined, LA_TODAY, { cents: 50000 });
    await sql`update public.bills set is_credit_card = true where id = ${billId}`;
    await sql`update public.entries set minimum_cents = 3000 where id = ${entryId}`;
    await sql`insert into public.payments (entry_id, amount_cents, paid_on) values (${entryId}, 1000, ${LA_TODAY})`;
    const rows = mine(await claim(), u);
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.amount_cents)).toBe(2000);
  });

  test('personal bills remind only their owner', async () => {
    const { owner, member } = await household();
    await setPrefs(owner, { household: true, personal: true });
    await setPrefs(member, { household: true, personal: true });
    await billWithEntry(owner, 'personal', undefined, LA_TODAY);
    const rows = mine(await claim(), owner, member);
    expect(rows.map((r) => r.profile_id)).toEqual([owner.id]);
  });

  test('personal reminders off means a personal bill sends nothing', async () => {
    const u = await newUser();
    await setPrefs(u, { personal: false, tz: 'America/Los_Angeles' });
    await billWithEntry(u, 'personal', undefined, LA_TODAY);
    expect(mine(await claim(), u)).toEqual([]);
  });

  test('household reminders off means a household bill sends nothing', async () => {
    const { owner, member, h } = await household();
    await setPrefs(owner, { household: false });
    await setPrefs(member, { household: false });
    await billWithEntry(owner, 'household', h, LA_TODAY);
    expect(mine(await claim(), owner, member)).toEqual([]);
  });

  test('a person who left the household no longer gets its bills', async () => {
    const { owner, member, h } = await household();
    await setPrefs(member, { household: true });
    await billWithEntry(owner, 'household', h, LA_TODAY);
    await sql`delete from public.memberships where profile_id = ${member.id}`;
    expect(mine(await claim(), member)).toEqual([]);
  });
});

describe('claim_reminders idempotence', () => {
  async function oneDue() {
    const u = await newUser();
    await setPrefs(u, { tz: 'America/Los_Angeles' });
    await billWithEntry(u, 'personal', undefined, LA_TODAY);
    return u;
  }

  test('running twice in the same day claims nothing the second time', async () => {
    const u = await oneDue();
    expect(mine(await claim(), u)).toHaveLength(1);
    expect(mine(await claim(), u)).toEqual([]);
    expect(mine(await claim(plusDays(LA_TODAY, 0) + 'T20:00:00Z'), u)).toEqual([]);
  });

  test('each kind is claimed at most once per entry, ever', async () => {
    const u = await newUser();
    await setPrefs(u, { tz: 'America/Los_Angeles' });
    // Overdue on days 1 through 3: only the first day sends.
    await billWithEntry(u, 'personal', undefined, plusDays(LA_TODAY, -1));
    expect(mine(await claim(), u)).toHaveLength(1);
    expect(mine(await claim('2030-01-16T07:30:00Z'), u)).toEqual([]);
    expect(mine(await claim('2030-01-17T07:30:00Z'), u)).toEqual([]);
  });

  test('a lead is claimed once, not again at 2 or 1 days before', async () => {
    const u = await newUser();
    await setPrefs(u, { tz: 'America/Los_Angeles' });
    await billWithEntry(u, 'personal', undefined, plusDays(LA_TODAY, 3));
    expect(mine(await claim(), u).map((r) => r.kind)).toEqual(['lead']);
    expect(mine(await claim('2030-01-16T07:30:00Z'), u)).toEqual([]);
    expect(mine(await claim('2030-01-17T07:30:00Z'), u)).toEqual([]);
  });

  test('two concurrent claims never return the same row', async () => {
    const users = await Promise.all([oneDue(), oneDue(), oneDue()]);
    const c1 = postgres(process.env.TEST_DB_URL!, { max: 1, onnotice: () => {} });
    const c2 = postgres(process.env.TEST_DB_URL!, { max: 1, onnotice: () => {} });
    try {
      const [a, b] = await Promise.all([claim(NOW, c1 as unknown as typeof sql), claim(NOW, c2 as unknown as typeof sql)]);
      const key = (r: Claim) => `${r.profile_id}:${r.entry_id}:${r.kind}`;
      const ka = mine(a, ...users).map(key);
      const kb = mine(b, ...users).map(key);
      expect(ka.filter((k) => kb.includes(k))).toEqual([]);
      expect([...ka, ...kb]).toHaveLength(users.length);
      // Whole-run overlap, including other data in the database.
      expect(a.map(key).filter((k) => b.map(key).includes(k))).toEqual([]);
    } finally {
      await c1.end({ timeout: 5 });
      await c2.end({ timeout: 5 });
    }
  }, 30000);

  const release = (u: TestUser, rows: Claim[], date = LA_TODAY) =>
    sql`select public.release_reminders(${u.id}, ${date}::date, ${rows.map((r) => r.entry_id)}::uuid[], ${rows.map((r) => r.kind)}::text[])`;
  const NEXT = '2030-01-16T07:30:00Z'; // 11:30 PM on Jan 15 in Los Angeles

  test('a released lead is claimed again the next day as lead', async () => {
    const u = await newUser();
    await setPrefs(u, { tz: 'America/Los_Angeles' });
    const bill = await billWithEntry(u, 'personal', undefined, plusDays(LA_TODAY, 3));
    const first = mine(await claim(), u);
    expect(first.map((r) => r.kind)).toEqual(['lead']);
    await release(u, first);
    const again = mine(await claim(NEXT), u);
    expect(again.map((r) => [r.entry_id, r.kind])).toEqual([[bill.entryId, 'lead']]);
  });

  test('a released due becomes overdue the next day', async () => {
    const u = await newUser();
    await setPrefs(u, { tz: 'America/Los_Angeles' });
    await billWithEntry(u, 'personal', undefined, LA_TODAY);
    const first = mine(await claim(), u);
    expect(first.map((r) => r.kind)).toEqual(['due']);
    await release(u, first);
    expect(mine(await claim(NEXT), u).map((r) => r.kind)).toEqual(['overdue']);
  });

  test('releasing a failed rerun keeps the earlier run sent claims', async () => {
    const u = await newUser();
    await setPrefs(u, { tz: 'America/Los_Angeles' });
    const x = await billWithEntry(u, 'personal', undefined, LA_TODAY, { name: 'X' });
    // Run A at 9 AM and run B at 9 PM, both on Jan 14 in Los Angeles.
    const a = mine(await claim('2030-01-14T17:00:00Z'), u);
    expect(a.map((r) => r.entry_id)).toEqual([x.entryId]);
    const y = await billWithEntry(u, 'personal', undefined, LA_TODAY, { name: 'Y' });
    const b = mine(await claim('2030-01-15T05:00:00Z'), u);
    expect(b.map((r) => r.entry_id)).toEqual([y.entryId]);
    await release(u, b);
    const left = await sql`select entry_id, kind from public.reminder_sends where profile_id = ${u.id}`;
    expect(left.map((r) => [r.entry_id, r.kind])).toEqual([[x.entryId, 'due']]);
    // Next day: X's due is never repeated (it is overdue now), Y is retried.
    const next = Object.fromEntries(mine(await claim(NEXT), u).map((r) => [r.entry_id, r.kind]));
    expect(next).toEqual({ [x.entryId]: 'overdue', [y.entryId]: 'overdue' });
    const dues = await sql`select entry_id from public.reminder_sends where profile_id = ${u.id} and kind = 'due'`;
    expect(dues.map((r) => r.entry_id)).toEqual([x.entryId]);
  });

  test('a release only removes the named pairs on the named date', async () => {
    const u = await newUser();
    await setPrefs(u, { tz: 'America/Los_Angeles' });
    const bill = await billWithEntry(u, 'personal', undefined, LA_TODAY);
    expect(mine(await claim(), u)).toHaveLength(1);
    await sql`insert into public.reminder_sends (profile_id, entry_id, kind, local_date)
              values (${u.id}, ${bill.entryId}, 'lead', '2030-01-10')`;
    // Wrong date, wrong kind: nothing goes.
    await sql`select public.release_reminders(${u.id}, '2030-01-13'::date, array[${bill.entryId}]::uuid[], array['due'])`;
    await sql`select public.release_reminders(${u.id}, ${LA_TODAY}::date, array[${bill.entryId}]::uuid[], array['overdue'])`;
    expect(await sql`select 1 from public.reminder_sends where profile_id = ${u.id}`).toHaveLength(2);
    await sql`select public.release_reminders(${u.id}, ${LA_TODAY}::date, array[${bill.entryId}]::uuid[], array['due'])`;
    const left = await sql`select kind from public.reminder_sends where profile_id = ${u.id}`;
    expect(left.map((r) => r.kind)).toEqual(['lead']);
  });

  test('release_reminders refuses null or mismatched arrays', async () => {
    const u = await newUser();
    const id = '00000000-0000-0000-0000-000000000001';
    await expect(
      sql`select public.release_reminders(${u.id}, ${LA_TODAY}::date, null::uuid[], null::text[])`,
    ).rejects.toThrow('bad_release');
    await expect(
      sql`select public.release_reminders(${u.id}, ${LA_TODAY}::date, array[${id}]::uuid[], array['due','lead'])`,
    ).rejects.toThrow('bad_release');
  });

  test('release_reminders touches only the named person', async () => {
    const a = await oneDue();
    const b = await oneDue();
    const claimed = mine(await claim(), a);
    await release(a, claimed);
    const rows = await sql`select profile_id from public.reminder_sends where profile_id in ${sql([a.id, b.id])}`;
    expect(rows.map((r) => r.profile_id)).toEqual([b.id]);
  });
});

describe('record_job_run', () => {
  test('inserts one finished row', async () => {
    const marker = `marker-${Math.random().toString(36).slice(2)}`;
    await sql`select public.record_job_run('reminders', false, ${marker})`;
    const rows = await sql`select job, ok, detail, started_at, finished_at from public.job_runs where detail = ${marker}`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.job).toBe('reminders');
    expect(rows[0]!.ok).toBe(false);
    expect(rows[0]!.finished_at).not.toBeNull();
    expect(rows[0]!.started_at).not.toBeNull();
    await sql`delete from public.job_runs where detail = ${marker}`;
  });

  test('refuses a job name the table does not allow', async () => {
    await expect(sql`select public.record_job_run('bogus', true, 'x')`).rejects.toThrow(/job_runs_job_check/);
  });
});

describe('reminder privileges', () => {
  const FNS = [
    'claim_reminders(timestamp with time zone)',
    'release_reminders(uuid,date,uuid[],text[])',
    'record_job_run(text,boolean,text)',
  ];

  test.each(['anon', 'authenticated'])('%s cannot execute the reminder functions', async (role) => {
    for (const f of FNS) {
      const [r] = await sql`select has_function_privilege(${role}, ${`public.${f}`}, 'execute') as v`;
      expect(r!.v, `${role} ${f}`).toBe(false);
    }
  });

  test('service_role can execute them, and PUBLIC cannot', async () => {
    for (const f of FNS) {
      const [r] = await sql`select has_function_privilege('service_role', ${`public.${f}`}, 'execute') as v`;
      expect(r!.v, f).toBe(true);
    }
    const open = await sql`
      select p.oid::regprocedure::text as name from pg_proc p
       where p.pronamespace = 'public'::regnamespace
         and p.proname in ('claim_reminders', 'release_reminders', 'record_job_run')
         and exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                      where a.grantee = 0 and a.privilege_type = 'EXECUTE')`;
    expect(open).toEqual([]);
  });

  test('all three are security definer with an empty search_path', async () => {
    const rows = await sql`
      select p.proname, p.prosecdef, p.proconfig from pg_proc p
       where p.pronamespace = 'public'::regnamespace
         and p.proname in ('claim_reminders', 'release_reminders', 'record_job_run')`;
    expect(rows).toHaveLength(3);
    for (const r of rows) {
      expect(r.prosecdef, r.proname).toBe(true);
      expect(r.proconfig, r.proname).toContain('search_path=""');
    }
  });

  test.each(['anon', 'authenticated'])('%s holds no privilege on reminder_sends', async (role) => {
    const held: string[] = [];
    for (const p of ['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger', 'maintain']) {
      const [r] = await sql`select has_table_privilege(${role}, 'public.reminder_sends', ${p}) as v`;
      if (r!.v) held.push(`table:${p}`);
    }
    for (const p of ['select', 'insert', 'update', 'references']) {
      const [r] = await sql`select has_any_column_privilege(${role}, 'public.reminder_sends', ${p}) as v`;
      if (r!.v) held.push(`column:${p}`);
    }
    expect(held).toEqual([]);
  });

  test('reminder_sends has RLS on and no policy', async () => {
    const [t] = await sql`select relrowsecurity from pg_class where oid = 'public.reminder_sends'::regclass`;
    expect(t!.relrowsecurity).toBe(true);
    const pol = await sql`select 1 from pg_policy where polrelid = 'public.reminder_sends'::regclass`;
    expect(pol).toEqual([]);
  });

  test('a signed-in client and an anonymous client are refused over the API', async () => {
    const u = await newUser();
    const anon = anonClient();
    for (const c of [u.client, anon]) {
      const r1 = await c.rpc('claim_reminders', { p_now: NOW });
      expect(r1.error).not.toBeNull();
      const r2 = await c.rpc('release_reminders', {
        p_profile: u.id,
        p_local_date: LA_TODAY,
        p_entry_ids: [],
        p_kinds: [],
      });
      expect(r2.error).not.toBeNull();
      const r3 = await c.rpc('record_job_run', { p_job: 'reminders', p_ok: true, p_detail: 'x' });
      expect(r3.error).not.toBeNull();
    }
    const sel = await u.client.from('reminder_sends' as never).select('*');
    expect(sel.error).not.toBeNull();
  });
});
