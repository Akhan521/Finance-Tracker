import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, test } from 'vitest';
import { mailbox, newBill, newUser, sleep, sql } from '../helpers/db.ts';

const API_URL = process.env.TEST_API_URL!;
const MAILPIT_URL = process.env.TEST_MAILPIT_URL!;
const FN = `${API_URL}/functions/v1/daily`;

// The local function reads CRON_SECRET from supabase/functions/.env (CI copies
// .env.example there). Read it the same way; never print it.
function cronSecret(): string {
  const text = readFileSync(new URL('../../supabase/functions/.env', import.meta.url), 'utf8');
  const m = /^CRON_SECRET=(.*)$/m.exec(text);
  if (!m || !m[1]) throw new Error('CRON_SECRET is not set in supabase/functions/.env');
  return m[1].trim();
}

const call = (headers: Record<string, string> = {}, method = 'POST') =>
  fetch(FN, { method, headers: { apikey: process.env.TEST_PUBLISHABLE_KEY!, ...headers } });

const people: string[] = [];
afterAll(async () => {
  // Deleting the bill cascades to its entries and reminder claims.
  for (const id of people) await sql`delete from public.bills where owner_id = ${id}`;
});

describe('daily function auth', () => {
  test('a missing or wrong cron secret is 401 and runs nothing', async () => {
    const [before] = await sql`select count(*)::int n from public.job_runs where job = 'reminders'`;
    const missing = await call();
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: 'unauthorized' });
    expect((await call({ 'x-cron-secret': 'wrong' })).status).toBe(401);
    expect((await call({ 'x-cron-secret': `${cronSecret()}x` })).status).toBe(401);
    const [after] = await sql`select count(*)::int n from public.job_runs where job = 'reminders'`;
    expect(after!.n).toBe(before!.n);
  });

  test('a method other than POST is 405', async () => {
    expect((await call({ 'x-cron-secret': cronSecret() }, 'GET')).status).toBe(405);
  });
});

describe('daily function run', () => {
  test('sends one Mailpit email per person, logs a count-only job run, and never repeats', async () => {
    const user = await newUser();
    people.push(user.id);
    const billName = `Zebra ${user.id.slice(0, 8)}`;
    // Pin the person's zone to UTC so "today" is the real UTC date the function sees.
    await sql`update public.profiles set time_zone = 'UTC', remind_personal = true where id = ${user.id}`;
    const today = new Date().toISOString().slice(0, 10);
    const bill = await newBill(user, { scope: 'personal', name: billName, schedule: 'once', anchor: '2020-01-01' });
    await sql`insert into public.entries (bill_id, due_date, expected_cents) values (${bill.id}, ${today}, 41200)`;

    const [{ t0 }] = (await sql`select clock_timestamp() as t0`) as unknown as { t0: Date }[];
    const res = await call({ 'x-cron-secret': cronSecret() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['emails', 'failed', 'ok', 'people', 'reminders']);
    expect(body.ok).toBe(true);
    expect(body.failed).toBe(0);

    for (let i = 0; i < 20 && (await mailbox.count(user.email)) === 0; i++) await sleep(250);
    expect(await mailbox.count(user.email)).toBe(1);

    const q = encodeURIComponent(`to:"${user.email}"`);
    const list = (await (await fetch(`${MAILPIT_URL}/api/v1/search?query=${q}`)).json()) as {
      messages: { ID: string; Subject: string }[];
    };
    expect(list.messages[0]!.Subject).toBe('Bills: 1 reminder for today');
    const msg = (await (await fetch(`${MAILPIT_URL}/api/v1/message/${list.messages[0]!.ID}`)).json()) as {
      Text: string;
    };
    expect(msg.Text).toContain(`Due today: ${billName}, $412`);
    expect(msg.Text).toContain('http://localhost:5173');
    expect(msg.Text).toContain('Turn reminders off in Settings.');

    // Find our run by time and shape, not by "the latest row": a scheduled
    // cron run could add a row of its own while the test runs.
    const runs = await sql`
      select ok, detail from public.job_runs
       where job = 'reminders' and finished_at >= ${t0}
       order by id`;
    const run = runs.find((r) => /^people=\d+ emails=\d+ failed=0 reminders=\d+$/.test(r.detail as string));
    expect(run, 'no ok counts-only reminders row after the request started').toBeDefined();
    expect(run!.ok).toBe(true);
    expect(run!.detail).not.toContain(user.email);
    expect(run!.detail).not.toContain(billName);

    // A rerun claims nothing for this person: still exactly one email.
    expect((await call({ 'x-cron-secret': cronSecret() })).status).toBe(200);
    await sleep(500);
    expect(await mailbox.count(user.email)).toBe(1);
  });
});
