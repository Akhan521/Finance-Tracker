import { beforeEach, describe, expect, test, vi } from 'vitest';
import { runReminders, type ClaimedHeadUp, type ClaimedRow, type RunDeps } from '../../supabase/functions/daily/run.ts';

const P1 = '11111111-1111-1111-1111-111111111111';
const P2 = '22222222-2222-2222-2222-222222222222';
const E1 = 'aaaaaaaa-0000-0000-0000-000000000001';
const E2 = 'aaaaaaaa-0000-0000-0000-000000000002';
const E3 = 'aaaaaaaa-0000-0000-0000-000000000003';

const H1 = 'hhhhhhhh-0000-0000-0000-000000000001';
const H2 = 'hhhhhhhh-0000-0000-0000-000000000002';

const headUp = (o: Partial<ClaimedHeadUp>): ClaimedHeadUp => ({
  profile_id: P1,
  email: 'one@test.local',
  scope: 'household',
  household_name: 'Zebra Household',
  removal_month: '2023-12-01',
  household_id: H1,
  ...o,
});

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
  const releasedHeadUps: { household: string | null; profile: string | null }[] = [];
  const recorded: { job: string; ok: boolean; detail: string }[] = [];
  const deps: RunDeps = {
    appUrl: 'https://app.example',
    now: () => new Date('2030-01-14T16:00:00Z'),
    claim: async () => ({ rows: ROWS, error: false }),
    send: async (m) => void sent.push(m),
    claimHeadsUps: async () => ({ rows: [], error: false }),
    releaseHeadsUp: async (household, profile) => {
      releasedHeadUps.push({ household, profile });
      return { error: false };
    },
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
  return { deps, sent, released, releasedHeadUps, recorded };
}

// Every console.error call must be exactly one fixed string: passing an Error
// (which JSON.stringify would hide as {}) or any data would fail here.
function expectOnlyFixedStrings(calls: unknown[][]): void {
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.every((c) => c.length === 1 && typeof c[0] === 'string')).toBe(true);
  expect(calls.map((c) => c[0]).join('\n')).not.toMatch(/test\.local|Zebra|hhhhhhhh/);
  expect(calls.map((c) => c[0]).join('\n')).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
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
    expect(r).toEqual({ ok: true, people: 2, emails: 2, failed: 0, reminders: 3, recordFailed: false, headUps: 0, headUpFailed: 0 });
    expect(recorded).toEqual([
      { job: 'reminders', ok: true, detail: 'people=2 emails=2 failed=0 reminders=3 heads_ups=0 heads_up_failed=0' },
    ]);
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
    expect(r).toEqual({ ok: false, people: 2, emails: 1, failed: 1, reminders: 3, recordFailed: false, headUps: 0, headUpFailed: 0 });
    expect(recorded[0]).toEqual({
      job: 'reminders',
      ok: false,
      detail: 'people=2 emails=1 failed=1 reminders=3 heads_ups=0 heads_up_failed=0',
    });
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
    expect(recorded).toEqual([
      { job: 'reminders', ok: false, detail: 'people=0 emails=0 failed=0 reminders=0 heads_ups=0 heads_up_failed=0 claim_failed=reminders' },
    ]);
    expect(r.ok).toBe(false);
  });

  test('nothing claimed is a successful empty run', async () => {
    const { deps, recorded } = fakes({ claim: async () => ({ rows: [], error: false }) });
    const r = await runReminders(deps);
    expect(r).toEqual({ ok: true, people: 0, emails: 0, failed: 0, reminders: 0, recordFailed: false, headUps: 0, headUpFailed: 0 });
    expect(recorded[0]!.detail).toBe('people=0 emails=0 failed=0 reminders=0 heads_ups=0 heads_up_failed=0');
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
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.detail).toContain(' claim_failed=reminders');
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
  describe('heads-ups', () => {
    const HU_ROWS: ClaimedHeadUp[] = [
      headUp({}),
      headUp({ profile_id: P2, email: 'two@test.local' }),
    ];

    test('are sent after the reminders, one email per row, with the right text', async () => {
      const order: string[] = [];
      const { deps, sent, recorded } = fakes({
        claimHeadsUps: async () => ({ rows: [headUp({ scope: 'personal', household_name: null, household_id: null })], error: false }),
        send: async (m) => void order.push(m.subject),
      });
      const r = await runReminders(deps);
      expect(order).toEqual([
        'Bills: 2 reminders for today',
        'Bills: 1 reminder for today',
        'Bills: old bill history will be removed soon',
      ]);
      expect(sent).toEqual([]);
      expect(r).toMatchObject({ ok: true, headUps: 1, headUpFailed: 0 });
      expect(recorded).toEqual([
        { job: 'reminders', ok: true, detail: 'people=2 emails=2 failed=0 reminders=3 heads_ups=1 heads_up_failed=0' },
      ]);
    });

    test('the claim is made once with the same now as the reminders', async () => {
      const nows: Date[] = [];
      const { deps } = fakes({
        claim: async (n) => (nows.push(n), { rows: [], error: false }),
        claimHeadsUps: async (n) => (nows.push(n), { rows: [], error: false }),
      });
      await runReminders(deps);
      expect(nows).toHaveLength(2);
      expect(nows[0]!.getTime()).toBe(nows[1]!.getTime());
    });

    test('a household with two failing owners is released exactly once', async () => {
      const { deps, releasedHeadUps, recorded } = fakes({
        claim: async () => ({ rows: [], error: false }),
        claimHeadsUps: async () => ({ rows: HU_ROWS, error: false }),
        send: async () => {
          throw new Error('smtp down');
        },
      });
      const r = await runReminders(deps);
      expect(releasedHeadUps).toEqual([{ household: H1, profile: null }]);
      expect(r).toMatchObject({ ok: false, headUps: 0, headUpFailed: 2 });
      expect(recorded[0]!.detail).toBe('people=0 emails=0 failed=0 reminders=0 heads_ups=0 heads_up_failed=2');
    });

    test('a failed owner releases the household even if the other owner got the email', async () => {
      const { deps, releasedHeadUps, sent } = fakes({
        claim: async () => ({ rows: [], error: false }),
        claimHeadsUps: async () => ({ rows: HU_ROWS, error: false }),
        send: async (m) => {
          if (m.to === 'one@test.local') throw new Error('x');
          sent.push(m);
        },
      });
      const r = await runReminders(deps);
      expect(sent.map((m) => m.to)).toEqual(['two@test.local']);
      expect(releasedHeadUps).toEqual([{ household: H1, profile: null }]);
      expect(r).toMatchObject({ headUps: 1, headUpFailed: 1 });
    });

    test('a personal failure releases by profile', async () => {
      const { deps, releasedHeadUps } = fakes({
        claim: async () => ({ rows: [], error: false }),
        claimHeadsUps: async () => ({
          rows: [headUp({ scope: 'personal', household_name: null, household_id: null })],
          error: false,
        }),
        send: async () => {
          throw new Error('x');
        },
      });
      await runReminders(deps);
      expect(releasedHeadUps).toEqual([{ household: null, profile: P1 }]);
    });

    test('a release error (or throw) is counted and logged with a fixed string, not thrown', async () => {
      for (const releaseHeadsUp of [
        async () => ({ error: true }),
        async (): Promise<{ error: boolean }> => {
          throw new Error('db said one@test.local Zebra');
        },
      ]) {
        vi.mocked(console.error).mockClear();
        const { deps } = fakes({
          claim: async () => ({ rows: [], error: false }),
          claimHeadsUps: async () => ({ rows: [headUp({})], error: false }),
          send: async () => {
            throw new Error('x');
          },
          releaseHeadsUp,
        });
        const r = await runReminders(deps);
        expect(r).toMatchObject({ ok: false, headUpFailed: 1 });
        expectOnlyFixedStrings(vi.mocked(console.error).mock.calls);
      }
    });

    test('a reminder claim error still runs the heads-ups', async () => {
      const { deps, recorded } = fakes({
        claim: async () => ({ rows: [], error: true }),
        claimHeadsUps: async () => ({ rows: [headUp({})], error: false }),
      });
      const r = await runReminders(deps);
      expect(r).toMatchObject({ ok: false, headUps: 1, headUpFailed: 0 });
      expect(recorded).toEqual([
        {
          job: 'reminders',
          ok: false,
          detail: 'people=0 emails=0 failed=0 reminders=0 heads_ups=1 heads_up_failed=0 claim_failed=reminders',
        },
      ]);
    });

    test('a heads-up claim error still runs the reminders', async () => {
      const { deps, sent, recorded } = fakes({ claimHeadsUps: async () => ({ rows: [], error: true }) });
      const r = await runReminders(deps);
      expect(sent).toHaveLength(2);
      expect(r).toMatchObject({ ok: false, emails: 2, headUps: 0 });
      expect(recorded[0]!.detail).toBe(
        'people=2 emails=2 failed=0 reminders=3 heads_ups=0 heads_up_failed=0 claim_failed=heads_ups',
      );
    });

    test('both claims failing (one by throwing) records both tokens and logs no data', async () => {
      const { deps, recorded } = fakes({
        claim: async () => ({ rows: [], error: true }),
        claimHeadsUps: async () => {
          throw new Error('db said one@test.local Zebra');
        },
      });
      const r = await runReminders(deps);
      expect(r.ok).toBe(false);
      expect(recorded[0]!.detail).toBe(
        'people=0 emails=0 failed=0 reminders=0 heads_ups=0 heads_up_failed=0 claim_failed=reminders,heads_ups',
      );
      expectOnlyFixedStrings(vi.mocked(console.error).mock.calls);
    });

    test('detail, result and logs hold no data', async () => {
      const { deps, recorded } = fakes({
        claim: async () => ({ rows: [], error: false }),
        claimHeadsUps: async () => ({ rows: HU_ROWS, error: false }),
        send: async () => {
          throw new Error('smtp said one@test.local Zebra Household');
        },
      });
      const r = await runReminders(deps);
      const blob = JSON.stringify([r, recorded]);
      for (const s of ['test.local', 'Zebra', H1, P1, P2, '2023']) expect(blob).not.toContain(s);
      expectOnlyFixedStrings(vi.mocked(console.error).mock.calls);
    });

    test('a row whose send throws or whose email cannot be built does not stop the others', async () => {
      const { deps, sent } = fakes({
        claim: async () => ({ rows: [], error: false }),
        claimHeadsUps: async () => ({
          rows: [
            headUp({ profile_id: P1, email: 'one@test.local', removal_month: 'garbage', household_id: H1 }),
            headUp({ profile_id: P2, email: 'two@test.local', household_id: H2 }),
          ],
          error: false,
        }),
      });
      const r = await runReminders(deps);
      expect(sent.map((m) => m.to)).toEqual(['two@test.local']);
      expect(r).toMatchObject({ headUps: 1, headUpFailed: 1 });
    });

    test('an invalid removal month counts as a failed send, releases its scope, logs no data', async () => {
      const { deps, releasedHeadUps, sent } = fakes({
        claim: async () => ({ rows: [], error: false }),
        claimHeadsUps: async () => ({ rows: [headUp({ removal_month: 'not-a-date' })], error: false }),
      });
      const r = await runReminders(deps);
      expect(sent).toEqual([]);
      expect(releasedHeadUps).toEqual([{ household: H1, profile: null }]);
      expect(r).toMatchObject({ ok: false, headUps: 0, headUpFailed: 1 });
      expectOnlyFixedStrings(vi.mocked(console.error).mock.calls);
    });

    test('a heads-up send failure does not release reminders', async () => {
      const { deps, released, releasedHeadUps } = fakes({
        claimHeadsUps: async () => ({ rows: [headUp({})], error: false }),
        send: async (m) => {
          if (m.subject.startsWith('Bills: old')) throw new Error('x');
        },
      });
      const r = await runReminders(deps);
      expect(released).toEqual([]);
      expect(releasedHeadUps).toEqual([{ household: H1, profile: null }]);
      expect(r).toMatchObject({ emails: 2, failed: 0, headUps: 0, headUpFailed: 1 });
    });

    test('a reminder send failure does not release heads-ups', async () => {
      const { deps, released, releasedHeadUps, sent } = fakes({
        claimHeadsUps: async () => ({ rows: [headUp({})], error: false }),
        send: async (m) => {
          if (m.subject.startsWith('Bills: 2 reminders')) throw new Error('x');
          sent.push(m);
        },
      });
      const r = await runReminders(deps);
      expect(released).toEqual([{ profile: P1, date: '2030-01-14', entryIds: [E1, E2], kinds: ['due', 'lead'] }]);
      expect(releasedHeadUps).toEqual([]);
      expect(r).toMatchObject({ failed: 1, headUps: 1, headUpFailed: 0 });
    });
  });
});
