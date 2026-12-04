import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, describe, expect, test } from 'vitest';
import {
  addMember,
  anonClient,
  newBill,
  newHousehold,
  newUser,
  sql,
  type TestUser,
} from '../helpers/db.ts';

// claim_heads_ups works on the whole database, so every test looks only at
// the rows for the people and households it created. Entries are built
// relative to scope_today (which uses the real now()), never to a fixed date.

const households: string[] = [];
const users: TestUser[] = [];

afterAll(async () => {
  // Deleting the bills cascades to entries.
  for (const u of users) await sql`delete from public.bills where owner_id = ${u.id}`;
  for (const id of households) await sql`delete from public.households where id = ${id}`;
});

type Claim = {
  profile_id: string;
  email: string;
  scope: string;
  household_name: string | null;
  removal_month: string | Date;
  household_id: string | null;
};

const NOW = '2030-03-01T12:00:00Z';
const claim = async (now = NOW, db: typeof sql = sql): Promise<Claim[]> =>
  (await db`select * from public.claim_heads_ups(${now}::timestamptz)`) as unknown as Claim[];

const forHousehold = (rows: Claim[], h: string) => rows.filter((r) => r.household_id === h);
const forPersonal = (rows: Claim[], u: TestUser) =>
  rows.filter((r) => r.scope === 'personal' && r.profile_id === u.id);
const ymd = (d: string | Date) => (d instanceof Date ? d.toISOString().slice(0, 10) : d);

type Setup = { owner: TestUser; owner2: TestUser; member: TestUser; h: string };

/** A household with two owners and one plain member. Windows default to 36. */
async function setup(): Promise<Setup> {
  const owner = await newUser();
  const owner2 = await newUser();
  const member = await newUser();
  users.push(owner, owner2, member);
  const h = await newHousehold(owner, 'Heads-up household');
  households.push(h);
  await addMember(h, owner, owner2);
  await addMember(h, owner, member);
  await sql`update public.memberships set role = 'owner' where household_id = ${h} and profile_id = ${owner2.id}`;
  // The setup itself must not leave a claim state behind.
  await sql`update public.households set heads_up_sent_at = null where id = ${h}`;
  await sql`update public.profiles set heads_up_sent_at = null where id in ${sql([owner.id, owner2.id, member.id])}`;
  return { owner, owner2, member, h };
}

/** A bill with no entries at all, so tests store exactly what they want. */
async function bill(u: TestUser, scope: 'household' | 'personal', h?: string): Promise<string> {
  const b = await newBill(u, {
    scope,
    ...(scope === 'household' ? { household: h! } : {}),
    schedule: 'once',
    anchor: '2020-01-01',
  });
  await sql`delete from public.entries where bill_id = ${b.id}`;
  return b.id;
}

/** Store an entry due `months` months and `days` days before the scope's today. */
async function entry(
  scope: { household?: string; owner?: string },
  billId: string,
  months: number,
  days = 0,
): Promise<string> {
  const [e] = await sql`
    insert into public.entries (bill_id, due_date, expected_cents)
    values (${billId},
            public.scope_today(${scope.household ?? null}::uuid, ${scope.owner ?? null}::uuid)
              - make_interval(months => ${months}, days => ${days}),
            5000)
    returning id, due_date`;
  return ymd(e!.due_date as string | Date);
}

/** Store a history row `months` months and `days` days before now. */
async function hist(
  scope: { household?: string; owner?: string },
  months: number,
  days = 0,
): Promise<Date> {
  const [r] = await sql`
    insert into public.history (household_id, owner_id, kind, created_at)
    values (${scope.household ?? null}, ${scope.owner ?? null}, 'bill_changed',
            now() - make_interval(months => ${months}, days => ${days}))
    returning created_at`;
  return r!.created_at as Date;
}

/** The scope-time-zone calendar date of an instant, as the claim computes it. */
async function localDate(at: Date, zone: string): Promise<string> {
  const [r] = await sql`select ((${at.toISOString()}::timestamptz) at time zone ${zone})::date as d`;
  return ymd(r!.d as string | Date);
}

const monthOf = (d: string) => `${d.slice(0, 7)}-01`;
const sentAt = async (table: 'households' | 'profiles', id: string) => {
  const [r] = await sql`select heads_up_sent_at as t from ${sql('public.' + table)} where id = ${id}`;
  return r!.t as Date | null;
};

describe('claim_heads_ups: household scope', () => {
  test('an entry inside the one-month band gives one row per owner, none for members', async () => {
    const s = await setup();
    const b = await bill(s.owner, 'household', s.h);
    const due = await entry({ household: s.h }, b, 35, 14);
    const rows = forHousehold(await claim(), s.h);
    expect(rows.map((r) => r.profile_id).sort()).toEqual([s.owner.id, s.owner2.id].sort());
    expect(rows.map((r) => r.email).sort()).toEqual([s.owner.email, s.owner2.email].sort());
    for (const r of rows) {
      expect(r.scope).toBe('household');
      expect(r.household_name).toBe('Heads-up household');
      expect(ymd(r.removal_month)).toBe(monthOf(due));
    }
    expect(rows.some((r) => r.profile_id === s.member.id)).toBe(false);
    expect(await sentAt('households', s.h)).not.toBeNull();
  });

  test('an entry already past the window also qualifies', async () => {
    const s = await setup();
    const b = await bill(s.owner, 'household', s.h);
    await entry({ household: s.h }, b, 40);
    expect(forHousehold(await claim(), s.h)).toHaveLength(2);
  });

  test('the band edge is strict: exactly scope_today - window + 1 month does not qualify, a day older does', async () => {
    const s = await setup();
    const b = await bill(s.owner, 'household', s.h);
    // Window 36: the edge is today - 35 months.
    await entry({ household: s.h }, b, 35);
    expect(forHousehold(await claim(), s.h)).toEqual([]);
    expect(await sentAt('households', s.h)).toBeNull();
    await entry({ household: s.h }, b, 35, 1);
    expect(forHousehold(await claim(), s.h)).toHaveLength(2);
  });

  test('an entry 34 months old (outside the band) gives nothing and claims nothing', async () => {
    const s = await setup();
    const b = await bill(s.owner, 'household', s.h);
    await entry({ household: s.h }, b, 34);
    expect(forHousehold(await claim(), s.h)).toEqual([]);
    expect(await sentAt('households', s.h)).toBeNull();
  });

  test('removal_month is the month of the oldest qualifying entry', async () => {
    const s = await setup();
    const b = await bill(s.owner, 'household', s.h);
    await entry({ household: s.h }, b, 35, 10);
    const oldest = await entry({ household: s.h }, b, 38);
    const rows = forHousehold(await claim(), s.h);
    expect(rows).toHaveLength(2);
    expect(ymd(rows[0]!.removal_month)).toBe(monthOf(oldest));
  });

  test('archived bills count', async () => {
    const s = await setup();
    const b = await bill(s.owner, 'household', s.h);
    await entry({ household: s.h }, b, 36);
    await sql`update public.bills set archived_at = now() where id = ${b}`;
    expect(forHousehold(await claim(), s.h)).toHaveLength(2);
  });

  test('a second claim the same day and on a later day returns nothing for the scope', async () => {
    const s = await setup();
    const b = await bill(s.owner, 'household', s.h);
    await entry({ household: s.h }, b, 36);
    expect(forHousehold(await claim(), s.h)).toHaveLength(2);
    expect(forHousehold(await claim(), s.h)).toEqual([]);
    expect(forHousehold(await claim('2030-03-02T12:00:00Z'), s.h)).toEqual([]);
  });

  test('a null window never claims', async () => {
    const s = await setup();
    await sql`update public.households set retention_months = null where id = ${s.h}`;
    const b = await bill(s.owner, 'household', s.h);
    await entry({ household: s.h }, b, 60);
    expect(forHousehold(await claim(), s.h)).toEqual([]);
    expect(await sentAt('households', s.h)).toBeNull();
  });

  test('the window is the household retention_months', async () => {
    const s = await setup();
    await sql`update public.households set retention_months = 24 where id = ${s.h}`;
    const b = await bill(s.owner, 'household', s.h);
    await entry({ household: s.h }, b, 30); // far from a 36 window, past a 24 window
    expect(forHousehold(await claim(), s.h)).toHaveLength(2);
  });

  test('personal bills of an owner never produce a household heads-up, and vice versa', async () => {
    const s = await setup();
    const pb = await bill(s.owner, 'personal');
    await entry({ owner: s.owner.id }, pb, 36);
    const hb = await bill(s.owner, 'household', s.h);
    await entry({ household: s.h }, hb, 34);
    const rows = await claim();
    expect(forHousehold(rows, s.h)).toEqual([]);
    expect(forPersonal(rows, s.owner)).toHaveLength(1);
    expect(await sentAt('households', s.h)).toBeNull();
  });
});

describe('claim_heads_ups: personal scope', () => {
  test('goes only to that person, with null household fields', async () => {
    const s = await setup();
    const b = await bill(s.member, 'personal');
    const due = await entry({ owner: s.member.id }, b, 35, 14);
    const rows = await claim();
    const mine = forPersonal(rows, s.member);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.email).toBe(s.member.email);
    expect(mine[0]!.household_name).toBeNull();
    expect(mine[0]!.household_id).toBeNull();
    expect(ymd(mine[0]!.removal_month)).toBe(monthOf(due));
    // Nobody else in the household hears about it.
    for (const u of [s.owner, s.owner2]) expect(forPersonal(rows, u)).toEqual([]);
    expect(forHousehold(rows, s.h)).toEqual([]);
    expect(await sentAt('profiles', s.member.id)).not.toBeNull();
    expect(await claim()).toSatisfy((r: Claim[]) => forPersonal(r, s.member).length === 0);
  });

  test('uses the person window, and a null window never claims', async () => {
    const s = await setup();
    await sql`update public.profiles set retention_months = 12 where id = ${s.member.id}`;
    await sql`update public.profiles set retention_months = null where id = ${s.owner.id}`;
    const b1 = await bill(s.member, 'personal');
    await entry({ owner: s.member.id }, b1, 12);
    const b2 = await bill(s.owner, 'personal');
    await entry({ owner: s.owner.id }, b2, 80);
    const rows = await claim();
    expect(forPersonal(rows, s.member)).toHaveLength(1);
    expect(forPersonal(rows, s.owner)).toEqual([]);
  });

  test('household data never produces a personal heads-up', async () => {
    const s = await setup();
    const b = await bill(s.owner, 'household', s.h);
    await entry({ household: s.h }, b, 36);
    const rows = await claim();
    expect(forPersonal(rows, s.owner)).toEqual([]);
    expect(forPersonal(rows, s.member)).toEqual([]);
    expect(forHousehold(rows, s.h)).toHaveLength(2);
  });
});

describe('claim_heads_ups: history counts', () => {
  test('a household with only history inside the band is claimed, with removal_month from that row', async () => {
    const s = await setup();
    const at = await hist({ household: s.h }, 35, 14);
    const rows = forHousehold(await claim(), s.h);
    expect(rows.map((r) => r.profile_id).sort()).toEqual([s.owner.id, s.owner2.id].sort());
    const d = await localDate(at, 'UTC');
    for (const r of rows) expect(ymd(r.removal_month)).toBe(monthOf(d));
    expect(await sentAt('households', s.h)).not.toBeNull();
  });

  test('a person with only history inside the band is claimed, with removal_month from that row', async () => {
    const s = await setup();
    const at = await hist({ owner: s.member.id }, 36);
    const mine = forPersonal(await claim(), s.member);
    expect(mine).toHaveLength(1);
    expect(ymd(mine[0]!.removal_month)).toBe(monthOf(await localDate(at, 'UTC')));
  });

  test('history outside the band (34 months old) does not qualify', async () => {
    const s = await setup();
    await hist({ household: s.h }, 34);
    await hist({ owner: s.member.id }, 34);
    const rows = await claim();
    expect(forHousehold(rows, s.h)).toEqual([]);
    expect(forPersonal(rows, s.member)).toEqual([]);
    expect(await sentAt('households', s.h)).toBeNull();
    expect(await sentAt('profiles', s.member.id)).toBeNull();
  });

  test('removal_month is the oldest of entries and history (history older)', async () => {
    const s = await setup();
    const b = await bill(s.owner, 'household', s.h);
    await entry({ household: s.h }, b, 35, 10);
    const at = await hist({ household: s.h }, 40);
    const rows = forHousehold(await claim(), s.h);
    expect(rows).toHaveLength(2);
    expect(ymd(rows[0]!.removal_month)).toBe(monthOf(await localDate(at, 'UTC')));
  });

  test('removal_month is the oldest of entries and history (entry older)', async () => {
    const s = await setup();
    const b = await bill(s.owner, 'household', s.h);
    const due = await entry({ household: s.h }, b, 41);
    await hist({ household: s.h }, 35, 10);
    const rows = forHousehold(await claim(), s.h);
    expect(rows).toHaveLength(2);
    expect(ymd(rows[0]!.removal_month)).toBe(monthOf(due));
  });

  test('personal removal_month mixes entries and history too', async () => {
    const s = await setup();
    const b = await bill(s.member, 'personal');
    await entry({ owner: s.member.id }, b, 35, 10);
    const at = await hist({ owner: s.member.id }, 42);
    const mine = forPersonal(await claim(), s.member);
    expect(ymd(mine[0]!.removal_month)).toBe(monthOf(await localDate(at, 'UTC')));
  });

  test('history dates use the scope time zone (household zone, and the profile zone for personal)', async () => {
    const s = await setup();
    await sql`update public.households set time_zone = 'Pacific/Kiritimati' where id = ${s.h}`;
    await sql`update public.profiles set time_zone = 'Pacific/Pago_Pago' where id = ${s.member.id}`;
    // About 40 months back, around a UTC month start. The household instant is
    // 5 minutes BEFORE it: Kiritimati (+14) is already in month M while UTC is
    // still in M-1, so a household branch using UTC would give M-1. The personal
    // instant is 5 minutes AFTER it: UTC is in M but Pago Pago (-11) is in M-1.
    const [anchor] = await sql`select date_trunc('month', now() - interval '40 months') as t`;
    const start = anchor!.t as Date;
    const hAt = new Date(start.getTime() - 5 * 60_000);
    const pAt = new Date(start.getTime() + 5 * 60_000);
    await sql`
      insert into public.history (household_id, kind, created_at) values (${s.h}, 'bill_changed', ${hAt})`;
    await sql`
      insert into public.history (owner_id, kind, created_at) values (${s.member.id}, 'bill_changed', ${pAt})`;
    const rows = await claim();
    const h = forHousehold(rows, s.h)[0]!;
    const p = forPersonal(rows, s.member)[0]!;
    const hMonth = monthOf(await localDate(hAt, 'Pacific/Kiritimati'));
    const pMonth = monthOf(await localDate(pAt, 'Pacific/Pago_Pago'));
    expect(ymd(h.removal_month)).toBe(hMonth);
    expect(ymd(p.removal_month)).toBe(pMonth);
    // The zone matters: UTC would have given a different month for each.
    expect(hMonth).not.toBe(monthOf(await localDate(hAt, 'UTC')));
    expect(pMonth).not.toBe(monthOf(await localDate(pAt, 'UTC')));
  });

  test('a scope with neither old entries nor old history gets nothing', async () => {
    const s = await setup();
    const b = await bill(s.owner, 'household', s.h);
    await entry({ household: s.h }, b, 1);
    await hist({ household: s.h }, 1);
    const rows = await claim();
    expect(forHousehold(rows, s.h)).toEqual([]);
    expect(forPersonal(rows, s.member)).toEqual([]);
  });

  test('personal history never qualifies the household, and household history never the person', async () => {
    const s = await setup();
    await hist({ owner: s.owner.id }, 40);
    const rows = await claim();
    expect(forHousehold(rows, s.h)).toEqual([]);
    expect(forPersonal(rows, s.owner)).toHaveLength(1);
    const s2 = await setup();
    await hist({ household: s2.h }, 40);
    const rows2 = await claim();
    expect(forHousehold(rows2, s2.h)).toHaveLength(2);
    expect(forPersonal(rows2, s2.owner)).toEqual([]);
  });

  test('a null window never claims on history either', async () => {
    const s = await setup();
    await sql`update public.households set retention_months = null where id = ${s.h}`;
    await hist({ household: s.h }, 80);
    expect(forHousehold(await claim(), s.h)).toEqual([]);
  });
});

describe('window changes reset the claim', () => {
  test('an owner changing the household window clears it, and the next claim returns it', async () => {
    const s = await setup();
    const b = await bill(s.owner, 'household', s.h);
    await entry({ household: s.h }, b, 30);
    expect(forHousehold(await claim(), s.h)).toEqual([]); // 36 window: not yet
    await entry({ household: s.h }, b, 36);
    expect(forHousehold(await claim(), s.h)).toHaveLength(2);
    expect(await sentAt('households', s.h)).not.toBeNull();
    const up = await s.owner.client.from('households').update({ retention_months: 24 }).eq('id', s.h);
    expect(up.error).toBeNull();
    expect(await sentAt('households', s.h)).toBeNull();
    expect(forHousehold(await claim(), s.h)).toHaveLength(2);
  });

  test('saving the same window does not clear the claim', async () => {
    const s = await setup();
    const b = await bill(s.owner, 'household', s.h);
    await entry({ household: s.h }, b, 36);
    await claim();
    const up = await s.owner.client.from('households').update({ retention_months: 36 }).eq('id', s.h);
    expect(up.error).toBeNull();
    expect(await sentAt('households', s.h)).not.toBeNull();
    expect(forHousehold(await claim(), s.h)).toEqual([]);
  });

  test('a person changing their own window clears the personal claim', async () => {
    const s = await setup();
    const b = await bill(s.member, 'personal');
    await entry({ owner: s.member.id }, b, 30);
    expect(forPersonal(await claim(), s.member)).toEqual([]);
    await entry({ owner: s.member.id }, b, 36);
    expect(forPersonal(await claim(), s.member)).toHaveLength(1);
    const up = await s.member.client.from('profiles').update({ retention_months: 24 }).eq('id', s.member.id);
    expect(up.error).toBeNull();
    expect(await sentAt('profiles', s.member.id)).toBeNull();
    expect(forPersonal(await claim(), s.member)).toHaveLength(1);
  });

  test('other profile updates (time zone) still work and keep the claim', async () => {
    const s = await setup();
    const b = await bill(s.member, 'personal');
    await entry({ owner: s.member.id }, b, 36);
    await claim();
    const ok = await s.member.client.from('profiles').update({ time_zone: 'America/New_York' }).eq('id', s.member.id);
    expect(ok.error).toBeNull();
    const bad = await s.member.client.from('profiles').update({ time_zone: 'Nope/Zone' }).eq('id', s.member.id);
    expect(bad.error?.message).toContain('bad_time_zone');
    expect(await sentAt('profiles', s.member.id)).not.toBeNull();
  });

  test('clients cannot set heads_up_sent_at directly', async () => {
    const s = await setup();
    const h = await s.owner.client
      .from('households')
      .update({ heads_up_sent_at: new Date().toISOString() } as never)
      .eq('id', s.h);
    const p = await s.member.client
      .from('profiles')
      .update({ heads_up_sent_at: new Date().toISOString() } as never)
      .eq('id', s.member.id);
    expect(h.error).not.toBeNull();
    expect(p.error).not.toBeNull();
    expect(await sentAt('households', s.h)).toBeNull();
    expect(await sentAt('profiles', s.member.id)).toBeNull();
  });
});

describe('concurrency and release', () => {
  test('two concurrent claims never return the same scope', async () => {
    const all = await Promise.all([setup(), setup(), setup()]);
    for (const s of all) {
      const b = await bill(s.owner, 'household', s.h);
      await entry({ household: s.h }, b, 36);
      const pb = await bill(s.member, 'personal');
      await entry({ owner: s.member.id }, pb, 36);
    }
    const c1 = postgres(process.env.TEST_DB_URL!, { max: 1, onnotice: () => {} });
    const c2 = postgres(process.env.TEST_DB_URL!, { max: 1, onnotice: () => {} });
    try {
      const [a, b] = await Promise.all([
        claim(NOW, c1 as unknown as typeof sql),
        claim(NOW, c2 as unknown as typeof sql),
      ]);
      const key = (r: Claim) => `${r.household_id ?? 'personal'}:${r.profile_id}`;
      const mineOnly = (rows: Claim[]) =>
        rows.filter((r) => all.some((s) => r.household_id === s.h || (r.scope === 'personal' && r.profile_id === s.member.id)));
      const ka = mineOnly(a).map(key);
      const kb = mineOnly(b).map(key);
      expect(ka.filter((k) => kb.includes(k))).toEqual([]);
      // 3 households x 2 owners + 3 personal rows, each claimed exactly once.
      expect([...ka, ...kb]).toHaveLength(9);
      // Whole-run overlap, including other data in the database.
      expect(a.map(key).filter((k) => b.map(key).includes(k))).toEqual([]);
    } finally {
      await c1.end({ timeout: 5 });
      await c2.end({ timeout: 5 });
    }
  }, 60000);

  test('release_heads_up with the household id makes the next claim return it again', async () => {
    const s = await setup();
    const b = await bill(s.owner, 'household', s.h);
    await entry({ household: s.h }, b, 36);
    expect(forHousehold(await claim(), s.h)).toHaveLength(2);
    await sql`select public.release_heads_up(${s.h}::uuid, null::uuid)`;
    expect(forHousehold(await claim(), s.h)).toHaveLength(2);
  });

  test('release_heads_up with a profile id re-opens only that personal scope', async () => {
    const s = await setup();
    const b = await bill(s.member, 'personal');
    await entry({ owner: s.member.id }, b, 36);
    const hb = await bill(s.owner, 'household', s.h);
    await entry({ household: s.h }, hb, 36);
    await claim();
    await sql`select public.release_heads_up(null::uuid, ${s.member.id}::uuid)`;
    const rows = await claim();
    expect(forPersonal(rows, s.member)).toHaveLength(1);
    expect(forHousehold(rows, s.h)).toEqual([]);
  });

  test('release_heads_up with both or neither argument raises bad_release', async () => {
    const s = await setup();
    await expect(
      sql`select public.release_heads_up(${s.h}::uuid, ${s.owner.id}::uuid)`,
    ).rejects.toThrow('bad_release');
    await expect(
      sql`select public.release_heads_up(null::uuid, null::uuid)`,
    ).rejects.toThrow('bad_release');
  });
});

describe('shape and privileges', () => {
  test('output columns are exactly the six listed, in order', async () => {
    const rows = (await sql`
      select x.name
        from pg_catalog.pg_proc p
        cross join lateral unnest(p.proargnames, p.proargmodes) with ordinality as x(name, mode, n)
       where p.oid = 'public.claim_heads_ups(timestamptz)'::regprocedure and x.mode = 't'
       order by x.n`) as unknown as { name: string }[];
    expect(rows.map((r) => r.name)).toEqual([
      'profile_id', 'email', 'scope', 'household_name', 'removal_month', 'household_id',
    ]);
    // A real row has exactly those keys too.
    const s = await setup();
    const b = await bill(s.owner, 'household', s.h);
    await entry({ household: s.h }, b, 36);
    const row = forHousehold(await claim(), s.h)[0]!;
    expect(Object.keys(row)).toEqual([
      'profile_id', 'email', 'scope', 'household_name', 'removal_month', 'household_id',
    ]);
  });

  test('anon and authenticated cannot execute either function, service_role can', async () => {
    for (const fn of ['claim_heads_ups(timestamptz)', 'release_heads_up(uuid, uuid)']) {
      const [r] = await sql`
        select has_function_privilege('anon', ${'public.' + fn}, 'execute') as anon,
               has_function_privilege('authenticated', ${'public.' + fn}, 'execute') as authed,
               has_function_privilege('service_role', ${'public.' + fn}, 'execute') as service`;
      expect(r).toEqual({ anon: false, authed: false, service: true });
    }
  });

  test('the API refuses both functions to anon and signed-in clients', async () => {
    const u = await newUser();
    users.push(u);
    const targets = [anonClient(), u.client];
    for (const c of targets) {
      const a = await c.rpc('claim_heads_ups', { p_now: NOW });
      expect(a.error).not.toBeNull();
      const b = await c.rpc('release_heads_up', { p_household: randomUUID(), p_profile: null as unknown as string });
      expect(b.error).not.toBeNull();
    }
  });
});
