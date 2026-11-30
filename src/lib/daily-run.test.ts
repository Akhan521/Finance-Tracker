import { beforeEach, describe, expect, test, vi } from 'vitest';
import { runReminders, type ClaimedRow, type RunDeps } from '../../supabase/functions/daily/run.ts';

const P1 = '11111111-1111-1111-1111-111111111111';
const P2 = '22222222-2222-2222-2222-222222222222';
const E1 = 'aaaaaaaa-0000-0000-0000-000000000001';
const E2 = 'aaaaaaaa-0000-0000-0000-000000000002';
const E3 = 'aaaaaaaa-0000-0000-0000-000000000003';

const row = (o: Partial<ClaimedRow>): ClaimedRow => ({
  profile_id: P1,
  email: 'one@test.local',
  local_date: '2030-01-14',
  entry_id: E1,
  kind: 'due',
  bill_name: 'Zebra Insurance',
  due_date: '2030-01-14',
  amount_cents: 8600,
  ...o,
});

const ROWS: ClaimedRow[] = [
  row({}),
  row({ entry_id: E2, kind: 'lead', bill_name: 'Moose Rent', due_date: '2030-01-20' }),
  row({ profile_id: P2, email: 'two@test.local', entry_id: E3, bill_name: 'Okapi Water' }),
];

function fakes(over: Partial<RunDeps> = {}) {
  const sent: { to: string; subject: string; text: string }[] = [];
  const released: { profile: string; date: string; entryIds: string[]; kinds: string[] }[] = [];
  const recorded: { job: string; ok: boolean; detail: string }[] = [];
  const deps: RunDeps = {
    appUrl: 'https://app.example',
    now: () => new Date('2030-01-14T16:00:00Z'),
    claim: async () => ({ rows: ROWS, error: false }),
    send: async (m) => void sent.push(m),
    release: async (profile, date, entryIds, kinds) => {
      released.push({ profile, date, entryIds, kinds });
      return { error: false };
    },
    record: async (job, ok, detail) => {
      recorded.push({ job, ok, detail });
      return { error: false };
    },
    ...over,
  };
  return { deps, sent, released, recorded };
}

// Every console.error call must be exactly one fixed string: passing an Error
// (which JSON.stringify would hide as {}) or any data would fail here.
function expectOnlyFixedStrings(calls: unknown[][]): void {
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.every((c) => c.length === 1 && typeof c[0] === 'string')).toBe(true);
  expect(calls.map((c) => c[0]).join('\n')).not.toMatch(/test\.local|Zebra/);
}

describe('runReminders', () => {
  // The run logs fixed, data-free lines on failure; keep the test output quiet.
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  test('groups two people into two sends', async () => {
    const { deps, sent, recorded } = fakes();
    const r = await runReminders(deps);
    expect(sent.map((m) => m.to)).toEqual(['one@test.local', 'two@test.local']);
    expect(sent[0]!.subject).toBe('Bills: 2 reminders for today');
    expect(sent[1]!.subject).toBe('Bills: 1 reminder for today');
    expect(r).toEqual({ ok: true, people: 2, emails: 2, failed: 0, reminders: 3, recordFailed: false });
    expect(recorded).toEqual([{ job: 'reminders', ok: true, detail: 'people=2 emails=2 failed=0 reminders=3' }]);
  });

  test('a failed send releases exactly that person pairs and date; others still sent', async () => {
    const { deps, sent, released, recorded } = fakes({
      send: async (m) => {
        if (m.to === 'one@test.local') throw new Error('smtp down');
        sent.push(m);
      },
    });
    const r = await runReminders(deps);
    expect(sent.map((m) => m.to)).toEqual(['two@test.local']);
    expect(released).toEqual([{ profile: P1, date: '2030-01-14', entryIds: [E1, E2], kinds: ['due', 'lead'] }]);
    expect(r).toEqual({ ok: false, people: 2, emails: 1, failed: 1, reminders: 3, recordFailed: false });
    expect(recorded[0]).toEqual({ job: 'reminders', ok: false, detail: 'people=2 emails=1 failed=1 reminders=3' });
  });

  test('a release error is counted, not thrown, and the run continues', async () => {
    const { deps, recorded } = fakes({
      send: async () => {
        throw new Error('x');
      },
      release: async () => ({ error: true }),
    });
    const r = await runReminders(deps);
    expect(r.ok).toBe(false);
    expect(r.failed).toBe(2);
    expect(recorded[0]!.ok).toBe(false);
  });

  test('a claim error records claim_failed and reports failure', async () => {
    const { deps, sent, recorded } = fakes({ claim: async () => ({ rows: [], error: true }) });
    const r = await runReminders(deps);
    expect(sent).toEqual([]);
    expect(recorded).toEqual([{ job: 'reminders', ok: false, detail: 'claim_failed' }]);
    expect(r.ok).toBe(false);
  });

  test('nothing claimed is a successful empty run', async () => {
    const { deps, recorded } = fakes({ claim: async () => ({ rows: [], error: false }) });
    const r = await runReminders(deps);
    expect(r).toEqual({ ok: true, people: 0, emails: 0, failed: 0, reminders: 0, recordFailed: false });
    expect(recorded[0]!.detail).toBe('people=0 emails=0 failed=0 reminders=0');
  });

  test('a record error is reported on the result', async () => {
    const { deps } = fakes({ record: async () => ({ error: true }) });
    const r = await runReminders(deps);
    expect(r.recordFailed).toBe(true);
  });

  test('summary and result hold counts only: no email, name or id', async () => {
    const { deps, recorded } = fakes({
      send: async () => {
        throw new Error('smtp said one@test.local Zebra Insurance');
      },
    });
    const r = await runReminders(deps);
    const blob = JSON.stringify([r, recorded]);
    for (const s of ['test.local', 'Zebra', 'Moose', 'Okapi', P1, P2, E1, E2, E3]) {
      expect(blob).not.toContain(s);
    }
  });

  test('a claim that throws is treated like a claim error and logs no data', async () => {
    const errors = vi.mocked(console.error);
    const { deps, recorded } = fakes({
      claim: async () => {
        throw new Error('db said one@test.local Zebra Insurance');
      },
    });
    const r = await runReminders(deps);
    expect(recorded).toEqual([{ job: 'reminders', ok: false, detail: 'claim_failed' }]);
    expect(r.ok).toBe(false);
    expectOnlyFixedStrings(errors.mock.calls);
  });

  test('a record that throws becomes recordFailed and logs no data', async () => {
    const errors = vi.mocked(console.error);
    const { deps } = fakes({
      record: async () => {
        throw new Error('db said one@test.local Zebra Insurance');
      },
    });
    const r = await runReminders(deps);
    expect(r.recordFailed).toBe(true);
    expect(r.emails).toBe(2);
    expectOnlyFixedStrings(errors.mock.calls);
  });

  test('a claim and a record that both throw still return a failed result', async () => {
    const { deps } = fakes({
      claim: async () => {
        throw new Error('x');
      },
      record: async () => {
        throw new Error('y');
      },
    });
    const r = await runReminders(deps);
    expect(r).toMatchObject({ ok: false, recordFailed: true });
  });
});
