import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { addMember, newBill, newHousehold, newUser, sql, type TestUser } from '../helpers/db.ts';

// run_maintenance() works on the whole database and uses now() and
// scope_today(), so every test builds its data relative to the real current
// date and only looks at the rows it created.

const households: string[] = [];
const owners: string[] = [];
const sessionIds: string[] = [];
let baselineJobRun = 0;

beforeAll(async () => {
  const [r] = await sql`select coalesce(max(id), 0)::int as m from public.job_runs`;
  baselineJobRun = r!.m as number;
});

afterAll(async () => {
  // Deleting the bills cascades to entries, payments and history rows.
  for (const id of owners) await sql`delete from public.bills where owner_id = ${id}`;
  for (const id of households) await sql`delete from public.households where id = ${id}`;
  if (sessionIds.length) await sql`delete from auth.sessions where id in ${sql(sessionIds)}`;
  await sql`delete from public.job_runs where id > ${baselineJobRun}`;
});

const run = () => sql`select public.run_maintenance()`;

/**
 * Set archived_at to an arbitrary past date as postgres. The guard trigger
 * would stamp now(), so it is switched off for this one update only and
 * restored in finally. The bill's own history (bill_created, bill_archived,
 * written now by triggers) is cleared too, as it would have aged out long
 * before; tests that need history add it afterwards.
 */
async function archiveAt(billId: string, months: number): Promise<void> {
  await sql`alter table public.bills disable trigger bills_archived_at_guard`;
  try {
    await sql`update public.bills set archived_at = now() - make_interval(months => ${months}) where id = ${billId}`;
  } finally {
    await sql`alter table public.bills enable trigger bills_archived_at_guard`;
  }
  await sql`delete from public.history where bill_id = ${billId}`;
}

type Setup = { owner: TestUser; h: string };

/** Days ago each scope's heads-up was sent; null means never sent. */
type HeadsUp = { h: number | null; p: number | null };
const SENT_LONG_AGO: HeadsUp = { h: 31, p: 31 };

/**
 * A user with a household; a null window means "never delete". Deletion is
 * gated on the heads-up, so by default both scopes had theirs 31 days ago.
 * It is set directly as postgres, after the windows (changing a window
 * clears it).
 */
async function setup(hMonths: number | null, pMonths: number | null, sent: HeadsUp = SENT_LONG_AGO): Promise<Setup> {
  const owner = await newUser();
  owners.push(owner.id);
  const h = await newHousehold(owner);
  households.push(h);
  await sql`update public.households set retention_months = ${hMonths} where id = ${h}`;
  await sql`update public.profiles set retention_months = ${pMonths} where id = ${owner.id}`;
  await setHeadsUp(h, owner.id, sent);
  return { owner, h };
}

async function setHeadsUp(h: string, ownerId: string, sent: HeadsUp): Promise<void> {
  const ago = (d: number | null) => (d === null ? null : sql`now() - make_interval(days => ${d})`);
  await sql`update public.households set heads_up_sent_at = ${ago(sent.h)} where id = ${h}`;
  await sql`update public.profiles set heads_up_sent_at = ${ago(sent.p)} where id = ${ownerId}`;
}

/** A bill whose schedule never makes entries near today: tests store exactly what they want. */
async function bill(s: Setup, scope: 'household' | 'personal'): Promise<string> {
  const b = await newBill(s.owner, {
    scope,
    ...(scope === 'household' ? { household: s.h } : {}),
    schedule: 'once',
    anchor: '2020-01-01',
  });
  return b.id;
}

/** Store an entry due `months` before the scope's today. */
async function entry(s: Setup, scope: 'household' | 'personal', billId: string, months: number): Promise<string> {
  const h = scope === 'household' ? s.h : null;
  const o = scope === 'household' ? null : s.owner.id;
  const [e] = await sql`
    insert into public.entries (bill_id, due_date, expected_cents)
    values (${billId}, public.scope_today(${h}::uuid, ${o}::uuid) - make_interval(months => ${months}), 5000)
    returning id`;
  return e!.id as string;
}

async function payment(entryId: string): Promise<string> {
  const [p] = await sql`
    insert into public.payments (entry_id, amount_cents, paid_on) values (${entryId}, 5000, current_date)
    returning id`;
  return p!.id as string;
}

async function history(s: Setup, scope: 'household' | 'personal', months: number): Promise<number> {
  const [r] = await sql`
    insert into public.history (household_id, owner_id, kind, created_at)
    values (${scope === 'household' ? s.h : null}, ${scope === 'household' ? null : s.owner.id},
            'bill_changed', now() - make_interval(months => ${months}))
    returning id`;
  return Number(r!.id);
}

const entryExists = async (id: string) =>
  ((await sql`select 1 from public.entries where id = ${id}`) as unknown as unknown[]).length === 1;
const paymentExists = async (id: string) =>
  ((await sql`select 1 from public.payments where id = ${id}`) as unknown as unknown[]).length === 1;
const historyExists = async (id: number) =>
  ((await sql`select 1 from public.history where id = ${id}`) as unknown as unknown[]).length === 1;
const billExists = async (id: string) =>
  ((await sql`select 1 from public.bills where id = ${id}`) as unknown as unknown[]).length === 1;

async function latestRun(): Promise<{ job: string; ok: boolean; detail: string }> {
  const rows = await sql`
    select job, ok, detail from public.job_runs where id > ${baselineJobRun} order by id desc limit 1`;
  expect(rows).toHaveLength(1);
  return rows[0] as unknown as { job: string; ok: boolean; detail: string };
}

describe('entry retention', () => {
  test('with a 36-month window, a 37-month-old entry and its payments go; a 35-month-old one stays', async () => {
    const s = await setup(36, 36);
    const b = await bill(s, 'household');
    const old = await entry(s, 'household', b, 37);
    const oldPay = await payment(old);
    const fresh = await entry(s, 'household', b, 35);
    const freshPay = await payment(fresh);
    await run();
    expect(await entryExists(old)).toBe(false);
    expect(await paymentExists(oldPay)).toBe(false);
    expect(await entryExists(fresh)).toBe(true);
    expect(await paymentExists(freshPay)).toBe(true);
    // The cascade that removed the payment must not write history of its own.
    const [gone] = await sql`
      select count(*)::int n from public.history where household_id = ${s.h} and kind = 'payment_removed'`;
    expect(gone!.n).toBe(0);
  });

  test('a null window ("never") keeps old entries, payments, history and archived bills', async () => {
    const s = await setup(null, null);
    const hb = await bill(s, 'household');
    const pb = await bill(s, 'personal');
    const he = await entry(s, 'household', hb, 100);
    const pe = await entry(s, 'personal', pb, 100);
    const hp = await payment(he);
    const hh = await history(s, 'household', 110);
    const ph = await history(s, 'personal', 110);
    const archived = await bill(s, 'household');
    await archiveAt(archived, 100);
    await run();
    expect(await entryExists(he)).toBe(true);
    expect(await entryExists(pe)).toBe(true);
    expect(await paymentExists(hp)).toBe(true);
    expect(await historyExists(hh)).toBe(true);
    expect(await historyExists(ph)).toBe(true);
    expect(await billExists(archived)).toBe(true);
  });

  test('the household window rules household data and the person window rules personal data', async () => {
    const s = await setup(12, 36);
    const hb = await bill(s, 'household');
    const pb = await bill(s, 'personal');
    const hOld = await entry(s, 'household', hb, 13);
    const hFresh = await entry(s, 'household', hb, 11);
    const pStays = await entry(s, 'personal', pb, 13);
    const pOld = await entry(s, 'personal', pb, 37);
    await run();
    expect(await entryExists(hOld)).toBe(false);
    expect(await entryExists(hFresh)).toBe(true);
    expect(await entryExists(pStays)).toBe(true);
    expect(await entryExists(pOld)).toBe(false);
  });

  test('a null household window does not follow the person window, and the reverse', async () => {
    const s = await setup(null, 12);
    const hb = await bill(s, 'household');
    const pb = await bill(s, 'personal');
    const hKeeps = await entry(s, 'household', hb, 40);
    const pGoes = await entry(s, 'personal', pb, 13);
    const s2 = await setup(12, null);
    const hb2 = await bill(s2, 'household');
    const pb2 = await bill(s2, 'personal');
    const hGoes = await entry(s2, 'household', hb2, 13);
    const pKeeps = await entry(s2, 'personal', pb2, 40);
    await run();
    expect(await entryExists(hKeeps)).toBe(true);
    expect(await entryExists(pGoes)).toBe(false);
    expect(await entryExists(hGoes)).toBe(false);
    expect(await entryExists(pKeeps)).toBe(true);
  });

  test('"today" comes from the scope: the household zone for household data, the profile zone for personal', async () => {
    const s = await setup(12, 12);
    // Far-off, different zones, so a UTC "today" would be a day off for most of the day.
    await sql`update public.households set time_zone = 'Pacific/Kiritimati' where id = ${s.h}`;
    await sql`update public.profiles set time_zone = 'Pacific/Pago_Pago' where id = ${s.owner.id}`;
    const hb = await bill(s, 'household');
    const pb = await bill(s, 'personal');
    // Exactly at the window edge is kept (the rule is strictly older than the
    // window); one day past it goes.
    const edge = async (b: string, h: string | null, o: string | null, offset: number): Promise<string> => {
      const [r] = await sql`
        insert into public.entries (bill_id, due_date, expected_cents)
        values (${b}, (public.scope_today(${h}::uuid, ${o}::uuid) - interval '12 months')::date - ${offset}::int, 1)
        returning id`;
      return r!.id as string;
    };
    const hEdge = await edge(hb, s.h, null, 0);
    const hPast = await edge(hb, s.h, null, 1);
    const pEdge = await edge(pb, null, s.owner.id, 0);
    const pPast = await edge(pb, null, s.owner.id, 1);
    await run();
    expect(await entryExists(hEdge)).toBe(true);
    expect(await entryExists(hPast)).toBe(false);
    expect(await entryExists(pEdge)).toBe(true);
    expect(await entryExists(pPast)).toBe(false);
  });
});

describe('the heads-up gate', () => {
  /** One old entry and one old history row in each scope, plus an old archived bill in each. */
  async function seed(s: Setup) {
    const hb = await bill(s, 'household');
    const pb = await bill(s, 'personal');
    const hArch = await bill(s, 'household');
    const pArch = await bill(s, 'personal');
    await archiveAt(hArch, 40);
    await archiveAt(pArch, 40);
    return {
      hEntry: await entry(s, 'household', hb, 40),
      pEntry: await entry(s, 'personal', pb, 40),
      hHist: await history(s, 'household', 40),
      pHist: await history(s, 'personal', 40),
      hArch,
      pArch,
    };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;
  const expectAll = async (r: Seeded, scope: 'household' | 'personal', kept: boolean) => {
    const k = scope === 'household' ? ['hEntry', 'hHist', 'hArch'] : ['pEntry', 'pHist', 'pArch'];
    expect(await entryExists(r[k[0] as 'hEntry'])).toBe(kept);
    expect(await historyExists(r[k[1] as 'hHist'])).toBe(kept);
    expect(await billExists(r[k[2] as 'hArch'])).toBe(kept);
  };

  test('past-window data is kept when no heads-up was ever sent', async () => {
    const s = await setup(36, 36, { h: null, p: null });
    const r = await seed(s);
    await run();
    await expectAll(r, 'household', true);
    await expectAll(r, 'personal', true);
  });

  test('kept 29 days after the heads-up, deleted 31 days after', async () => {
    const early = await setup(36, 36, { h: 29, p: 29 });
    const e = await seed(early);
    const late = await setup(36, 36, { h: 31, p: 31 });
    const l = await seed(late);
    await run();
    await expectAll(e, 'household', true);
    await expectAll(e, 'personal', true);
    await expectAll(l, 'household', false);
    await expectAll(l, 'personal', false);
  });

  test('a heads-up exactly 30 days old (one transaction, one now()) is not yet enough: data is kept', async () => {
    const s = await setup(36, 36, { h: null, p: null });
    const r = await seed(s);
    // now() is fixed per transaction, so the stamp is exactly now() - 30 days
    // when run_maintenance compares it. Strictly older is required, so a
    // "<=" would delete here.
    await sql.begin(async (tx) => {
      await tx`update public.households set heads_up_sent_at = now() - interval '30 days' where id = ${s.h}`;
      await tx`update public.profiles set heads_up_sent_at = now() - interval '30 days' where id = ${s.owner.id}`;
      await tx`select public.run_maintenance()`;
    });
    await expectAll(r, 'household', true);
    await expectAll(r, 'personal', true);
  });

  test('a household with an old heads-up loses its data while a person without one keeps theirs', async () => {
    const s = await setup(36, 36, { h: 31, p: null });
    const r = await seed(s);
    await run();
    await expectAll(r, 'household', false);
    await expectAll(r, 'personal', true);
  });

  test('a person with an old heads-up loses their data while a household without one keeps its own', async () => {
    const s = await setup(36, 36, { h: null, p: 31 });
    const r = await seed(s);
    await run();
    await expectAll(r, 'household', true);
    await expectAll(r, 'personal', false);
  });

  test('another scope heads-up does not unlock this one (household stamp only, personal 29 days)', async () => {
    const s = await setup(36, 36, { h: 90, p: 29 });
    const r = await seed(s);
    await run();
    await expectAll(r, 'household', false);
    await expectAll(r, 'personal', true);
  });

  test('changing the window clears the heads-up and pauses deletion', async () => {
    const s = await setup(36, 36);
    const r = await seed(s);
    await sql`update public.households set retention_months = 24 where id = ${s.h}`;
    await sql`update public.profiles set retention_months = 24 where id = ${s.owner.id}`;
    await run();
    await expectAll(r, 'household', true);
    await expectAll(r, 'personal', true);
  });

  test('sessions, invites and job_runs are cleaned with no heads-up at all', async () => {
    const s = await setup(36, 36, { h: null, p: null });
    const sess = randomUUID();
    sessionIds.push(sess);
    await sql`
      insert into auth.sessions (id, user_id, created_at, updated_at)
      values (${sess}, ${s.owner.id}, now() - interval '40 days', now())`;
    const marker = `gate-${randomUUID()}`;
    await sql`
      insert into public.job_runs (job, started_at, finished_at, ok, detail)
      values ('reminders', now() - interval '100 days', now() - interval '100 days', true, ${marker})`;
    const invite = await s.owner.client
      .from('invites')
      .insert({ household_id: s.h, email: `${randomUUID()}@test.local` })
      .select('id')
      .single();
    expect(invite.error).toBeNull();
    await sql`alter table public.invites disable trigger invites_before_update`;
    try {
      await sql`update public.invites set expires_at = now() - interval '40 days' where id = ${invite.data!.id}`;
    } finally {
      await sql`alter table public.invites enable trigger invites_before_update`;
    }
    await run();
    expect((await sql`select 1 from auth.sessions where id = ${sess}`).length).toBe(0);
    expect((await sql`select 1 from public.job_runs where detail = ${marker}`).length).toBe(0);
    expect((await sql`select 1 from public.invites where id = ${invite.data!.id}`).length).toBe(0);
  });

  test('the step counts in the job record only count gated deletions', async () => {
    const s = await setup(36, 36, { h: null, p: null });
    await seed(s);
    await run();
    const r = await latestRun();
    expect(r.detail).toMatch(/ entries=0 history=0 bills=0 /);
  });
});

describe('history retention', () => {
  test('household history follows the household window and personal history the person window', async () => {
    const s = await setup(12, 36);
    const hOld = await history(s, 'household', 13);
    const hFresh = await history(s, 'household', 11);
    const pStays = await history(s, 'personal', 13);
    const pOld = await history(s, 'personal', 37);
    await run();
    expect(await historyExists(hOld)).toBe(false);
    expect(await historyExists(hFresh)).toBe(true);
    expect(await historyExists(pStays)).toBe(true);
    expect(await historyExists(pOld)).toBe(false);
  });

  test('a null window on one scope keeps that scope only', async () => {
    const s = await setup(null, 12);
    const hKeeps = await history(s, 'household', 60);
    const pGoes = await history(s, 'personal', 13);
    await run();
    expect(await historyExists(hKeeps)).toBe(true);
    expect(await historyExists(pGoes)).toBe(false);
  });
});

describe('archived bills', () => {
  test('goes when archived before the window with no entries left; stays with entries or when recent', async () => {
    const s = await setup(36, 36);
    const archive = archiveAt;

    const bare = await bill(s, 'household');
    await archive(bare, 37);

    const withEntry = await bill(s, 'household');
    await archive(withEntry, 37);
    // Added after archiving, because archiving may clear untouched entries.
    await entry(s, 'household', withEntry, 1);

    const recent = await bill(s, 'household');
    await archive(recent, 1);

    const justInside = await bill(s, 'household');
    await archive(justInside, 35);

    // Its only entry is older than the window: step 2 removes it, then the bill goes.
    const onlyOld = await bill(s, 'household');
    await archive(onlyOld, 37);
    await entry(s, 'household', onlyOld, 38);

    // A live (not archived) bill with no entries is never deleted.
    const live = await bill(s, 'household');

    await run();
    expect(await billExists(bare)).toBe(false);
    expect(await billExists(withEntry)).toBe(true);
    expect(await billExists(recent)).toBe(true);
    expect(await billExists(justInside)).toBe(true);
    expect(await billExists(onlyOld)).toBe(false);
    expect(await billExists(live)).toBe(true);
  });

  test('in-window history keeps an archived bill; history older than the window does not', async () => {
    const s = await setup(36, 36);
    const kept = await bill(s, 'household');
    await archiveAt(kept, 37);
    await sql`insert into public.history (household_id, bill_id, kind) values (${s.h}, ${kept}, 'bill_changed')`;
    const dropped = await bill(s, 'household');
    await archiveAt(dropped, 37);
    await sql`
      insert into public.history (household_id, bill_id, kind, created_at)
      values (${s.h}, ${dropped}, 'bill_changed', now() - interval '40 months')`;
    await run();
    expect(await billExists(kept)).toBe(true);
    expect(await billExists(dropped)).toBe(false);
  });

  test('a personal archived bill uses the person window', async () => {
    const s = await setup(12, 36);
    const b1 = await bill(s, 'personal');
    await archiveAt(b1, 13);
    const b2 = await bill(s, 'personal');
    await archiveAt(b2, 37);
    const b3 = await bill(s, 'household');
    await archiveAt(b3, 13);
    await run();
    expect(await billExists(b1)).toBe(true);
    expect(await billExists(b2)).toBe(false);
    expect(await billExists(b3)).toBe(false);
  });
});

describe('the archived_at guard', () => {
  async function memberBill() {
    const s = await setup(36, 36);
    const member = await newUser();
    owners.push(member.id);
    await addMember(s.h, s.owner, member);
    const id = await bill(s, 'household');
    const archivedAt = async () =>
      (await sql`select archived_at from public.bills where id = ${id}`)[0]!.archived_at as Date | null;
    return { member, id, archivedAt };
  }

  test('a member who archives with a backdated archived_at gets about now()', async () => {
    const { member, id, archivedAt } = await memberBill();
    const r = await member.client.from('bills').update({ archived_at: '2020-01-01T00:00:00Z' }).eq('id', id);
    expect(r.error).toBeNull();
    const at = await archivedAt();
    expect(at).not.toBeNull();
    expect(Math.abs(Date.now() - at!.getTime())).toBeLessThan(60_000);
  });

  test('changing an existing archived_at to an older date keeps the original; restoring still works', async () => {
    const { member, id, archivedAt } = await memberBill();
    await member.client.from('bills').update({ archived_at: new Date().toISOString() }).eq('id', id);
    const first = await archivedAt();
    const r = await member.client.from('bills').update({ archived_at: '2020-01-01T00:00:00Z' }).eq('id', id);
    expect(r.error).toBeNull();
    expect((await archivedAt())!.getTime()).toBe(first!.getTime());
    const restore = await member.client.from('bills').update({ archived_at: null }).eq('id', id);
    expect(restore.error).toBeNull();
    expect(await archivedAt()).toBeNull();
  });
});

describe('sessions, invites and job_runs', () => {
  test('a 31-day-old session is deleted and a 29-day-old one stays', async () => {
    const u = await newUser();
    owners.push(u.id);
    const mk = async (days: number): Promise<string> => {
      const id = randomUUID();
      sessionIds.push(id);
      await sql`
        insert into auth.sessions (id, user_id, created_at, updated_at)
        values (${id}, ${u.id}, now() - make_interval(days => ${days}), now())`;
      return id;
    };
    const old = await mk(31);
    const fresh = await mk(29);
    const [live] = await sql`select id from auth.sessions where user_id = ${u.id} and id not in (${old}, ${fresh})`;
    expect(live).toBeDefined();
    await run();
    const left = (await sql`select id from auth.sessions where user_id = ${u.id}`).map((r) => r.id as string);
    expect(left).not.toContain(old);
    expect(left).toContain(fresh);
    expect(left).toContain(live!.id as string);
  });

  test('ended invites older than 30 days go; recent and open ones stay', async () => {
    const s = await setup(36, 36);
    // Invites are created the real way (the owner's own client: the insert
    // trigger refuses anyone else and resets every timestamp), then the
    // timestamps are moved with sql. The update trigger forces cancelled_at to
    // now(), so it is switched off only while the rows are set up (try/finally).
    const mk = async (cols: { accepted?: number; cancelled?: number; expiredDaysAgo?: number }): Promise<string> => {
      const ins = await s.owner.client
        .from('invites')
        .insert({ household_id: s.h, email: `${randomUUID()}@test.local` })
        .select('id')
        .single();
      if (ins.error || !ins.data) throw new Error(`invite failed: ${ins.error?.message}`);
      const id = ins.data.id;
      const ago = (d: number | undefined) => (d === undefined ? null : sql`now() - make_interval(days => ${d})`);
      await sql`
        update public.invites set
          created_at = now() - interval '60 days',
          expires_at = ${cols.expiredDaysAgo !== undefined ? sql`now() - make_interval(days => ${cols.expiredDaysAgo})` : sql`now() + interval '5 days'`},
          accepted_at = ${ago(cols.accepted)},
          cancelled_at = ${ago(cols.cancelled)}
        where id = ${id}`;
      return id;
    };
    const ids: Record<string, string> = {};
    await sql`alter table public.invites disable trigger invites_before_update`;
    try {
      ids.acceptedOld = await mk({ accepted: 31 });
      ids.acceptedFresh = await mk({ accepted: 29 });
      ids.cancelledOld = await mk({ cancelled: 31 });
      ids.cancelledFresh = await mk({ cancelled: 29 });
      ids.expiredOld = await mk({ expiredDaysAgo: 31 });
      ids.expiredFresh = await mk({ expiredDaysAgo: 29 });
      ids.open = await mk({});
    } finally {
      await sql`alter table public.invites enable trigger invites_before_update`;
    }
    await run();
    const left = (await sql`select id from public.invites where household_id = ${s.h}`).map((r) => r.id as string);
    expect(left.sort()).toEqual(
      [ids.acceptedFresh!, ids.cancelledFresh!, ids.expiredFresh!, ids.open!].sort(),
    );
    for (const gone of [ids.acceptedOld!, ids.cancelledOld!, ids.expiredOld!]) expect(left).not.toContain(gone);
  });

  test('job_runs older than 90 days go; newer ones stay', async () => {
    const marker = `retention-${randomUUID()}`;
    await sql`
      insert into public.job_runs (job, started_at, finished_at, ok, detail) values
        ('reminders', now() - interval '91 days', now() - interval '91 days', true, ${marker}),
        ('reminders', now() - interval '89 days', now() - interval '89 days', true, ${marker}),
        ('maintenance', now() - interval '120 days', now() - interval '120 days', false, ${marker})`;
    await run();
    const rows = await sql`select started_at from public.job_runs where detail = ${marker}`;
    expect(rows).toHaveLength(1);
    const age = Date.now() - new Date(rows[0]!.started_at as Date).getTime();
    expect(age).toBeLessThan(90 * 86_400_000);
    await sql`delete from public.job_runs where detail = ${marker}`;
  });
});

describe('extending entries', () => {
  test('entries are topped back up to about 12 months ahead', async () => {
    const s = await setup(36, 36);
    const b = await newBill(s.owner, { scope: 'household', household: s.h, schedule: 'monthly' });
    const horizon = (n: number) => sql`
      select max(due_date) >= public.scope_today(${s.h}::uuid, null) + make_interval(months => ${n}) as v
        from public.entries where bill_id = ${b.id}`;
    expect((await horizon(11))[0]!.v).toBe(true);
    // Simulate time passing: drop everything beyond about 6 months out.
    await sql`
      delete from public.entries
       where bill_id = ${b.id}
         and due_date > public.scope_today(${s.h}::uuid, null) + interval '6 months'`;
    expect((await horizon(7))[0]!.v).toBe(false);
    await run();
    expect((await horizon(11))[0]!.v).toBe(true);
    const [over] = await sql`
      select max(due_date) > public.scope_today(${s.h}::uuid, null) + interval '12 months' as v
        from public.entries where bill_id = ${b.id}`;
    expect(over!.v).toBe(false);
  });
});

describe('the job record', () => {
  test('a good run writes one maintenance row with counts only', async () => {
    const s = await setup(36, 36);
    const b = await bill(s, 'household');
    await entry(s, 'household', b, 40);
    const [before] = await sql`select count(*)::int n from public.job_runs where job = 'maintenance'`;
    await run();
    const [after] = await sql`select count(*)::int n from public.job_runs where job = 'maintenance'`;
    expect(after!.n).toBe(before!.n + 1);
    const r = await latestRun();
    expect(r.job).toBe('maintenance');
    expect(r.ok).toBe(true);
    expect(r.detail).toMatch(
      /^extended=ok entries=\d+ history=\d+ bills=\d+ sessions=\d+ invites=\d+ job_runs=\d+ failed=none$/,
    );
    expect(Number(/entries=(\d+)/.exec(r.detail)![1])).toBeGreaterThanOrEqual(1);
  });

  test('a failing step records ok = false with its name, the others still run, and no error text leaks', async () => {
    const s = await setup(36, 36);
    const b = await bill(s, 'household');
    const oldEntry = await entry(s, 'household', b, 40);
    const oldHistory = await history(s, 'household', 40);
    const u = await newUser();
    owners.push(u.id);
    const sess = randomUUID();
    sessionIds.push(sess);
    await sql`
      insert into auth.sessions (id, user_id, created_at, updated_at)
      values (${sess}, ${u.id}, now() - interval '40 days', now())`;

    // Make the history step fail: a temporary trigger refuses every history delete.
    // The trigger and its function are dropped in finally, even if an assertion fails.
    const secret = `leak-${randomUUID()}`;
    await sql.unsafe(`
      create function public.tmp_retention_block() returns trigger language plpgsql as
      $f$ begin raise exception '${secret}'; end $f$;
      create trigger tmp_retention_block before delete on public.history
        for each row execute function public.tmp_retention_block();`);
    try {
      await run();
    } finally {
      await sql.unsafe(`
        drop trigger tmp_retention_block on public.history;
        drop function public.tmp_retention_block();`);
    }
    const r = await latestRun();
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/ failed=history$/);
    expect(r.detail).not.toContain(secret);
    expect(r.detail).not.toMatch(/leak|exception|error/i);
    // The failed step rolled back, the steps around it ran.
    expect(await historyExists(oldHistory)).toBe(true);
    expect(await entryExists(oldEntry)).toBe(false);
    expect((await sql`select 1 from auth.sessions where id = ${sess}`).length).toBe(0);
  });
});

describe('access', () => {
  test.each(['anon', 'authenticated', 'service_role', 'public'])('%s cannot execute run_maintenance', async (role) => {
    const [r] =
      role === 'public'
        ? await sql`select has_function_privilege('public', 'public.run_maintenance()', 'execute') as v`
        : await sql`select has_function_privilege(${role}, 'public.run_maintenance()', 'execute') as v`;
    expect(r!.v).toBe(false);
  });

  test('it is a security definer with an empty search_path, owned by postgres', async () => {
    const [f] = await sql`
      select p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) as owner
        from pg_proc p where p.oid = 'public.run_maintenance()'::regprocedure`;
    expect(f!.prosecdef).toBe(true);
    expect(f!.proconfig).toContain('search_path=""');
    expect(f!.owner).toBe('postgres');
  });

  test('the maintenance-daily job exists, runs at 09:15 UTC, is active, and calls only run_maintenance', async () => {
    const jobs = await sql`select schedule, active, command from cron.job where jobname = 'maintenance-daily'`;
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.schedule).toBe('15 9 * * *');
    expect(jobs[0]!.active).toBe(true);
    expect((jobs[0]!.command as string).trim().replace(/;$/, '')).toBe('select public.run_maintenance()');
  });
});
