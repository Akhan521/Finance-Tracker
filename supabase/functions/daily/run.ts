// The whole run logic of the daily reminder job, with its dependencies
// injected so unit tests can fake them. No Deno globals; the only import is
// the pure email builder. Summaries and results hold COUNTS ONLY: never a
// name, email, bill name or id (the repo is public and logs are shared).
import { buildHeadsUpEmail, buildReminderEmail, type ReminderItem } from '../_shared/reminder-email.ts'

export type ClaimedRow = {
  profile_id: string
  email: string
  local_date: string
  entry_id: string
  kind: string
  bill_name: string
  due_date: string
  amount_cents: number | string
}

export type ClaimedHeadUp = {
  profile_id: string
  email: string
  scope: string
  household_name: string | null
  removal_month: string
  household_id: string | null
}

export type RunDeps = {
  appUrl: string
  now: () => Date
  claim: (now: Date) => Promise<{ rows: ClaimedRow[]; error: boolean }>
  send: (msg: { to: string; subject: string; text: string }) => Promise<void>
  claimHeadsUps: (now: Date) => Promise<{ rows: ClaimedHeadUp[]; error: boolean }>
  releaseHeadsUp: (household: string | null, profile: string | null) => Promise<{ error: boolean }>
  release: (
    profile: string,
    localDate: string,
    entryIds: string[],
    kinds: string[],
  ) => Promise<{ error: boolean }>
  record: (job: string, ok: boolean, detail: string) => Promise<{ error: boolean }>
}

export type RunResult = {
  ok: boolean
  people: number
  emails: number
  failed: number
  reminders: number
  headUps: number
  headUpFailed: number
  recordFailed: boolean
}

export async function runReminders(deps: RunDeps): Promise<RunResult> {
  const safeRecord = async (job: string, ok: boolean, detail: string): Promise<{ error: boolean }> => {
    try {
      return await deps.record(job, ok, detail)
    } catch {
      return { error: true }
    }
  }
  // A dependency that throws is treated exactly like one that returns an
  // error. Nothing about the thrown value is logged: it could carry data.
  // Both claims use the same now, and each part runs even if the other's
  // claim fails.
  const now = deps.now()
  const people = { count: 0, emails: 0, failed: 0, reminders: 0 }
  let reminderClaimFailed = false
  let claimed: { rows: ClaimedRow[]; error: boolean }
  try {
    claimed = await deps.claim(now)
  } catch {
    claimed = { rows: [], error: true }
  }
  if (claimed.error) {
    reminderClaimFailed = true
    console.error('daily: claim failed')
  } else {
    await sendReminders(deps, claimed.rows, people)
  }

  let headUpClaimFailed = false
  let headUpRows: ClaimedHeadUp[] = []
  try {
    const hu = await deps.claimHeadsUps(now)
    headUpRows = hu.rows
    headUpClaimFailed = hu.error
  } catch {
    headUpClaimFailed = true
  }
  if (headUpClaimFailed) {
    headUpRows = []
    console.error('daily: heads-up claim failed')
  }
  const hu = await sendHeadUps(deps, headUpRows)

  const ok = people.failed === 0 && hu.failed === 0 && !reminderClaimFailed && !headUpClaimFailed
  const tokens = [reminderClaimFailed ? 'reminders' : '', headUpClaimFailed ? 'heads_ups' : ''].filter(Boolean)
  const detail =
    `people=${people.count} emails=${people.emails} failed=${people.failed} reminders=${people.reminders}` +
    ` heads_ups=${hu.sent} heads_up_failed=${hu.failed}` +
    (tokens.length > 0 ? ` claim_failed=${tokens.join(',')}` : '')
  const rec = await safeRecord('reminders', ok, detail)
  if (rec.error) console.error('daily: recording the run failed')
  return {
    ok,
    people: people.count,
    emails: people.emails,
    failed: people.failed,
    reminders: people.reminders,
    headUps: hu.sent,
    headUpFailed: hu.failed,
    recordFailed: rec.error,
  }
}

async function sendReminders(
  deps: RunDeps,
  claimedRows: ClaimedRow[],
  out: { count: number; emails: number; failed: number; reminders: number },
): Promise<void> {
  const byPerson = new Map<string, ClaimedRow[]>()
  for (const r of claimedRows) {
    const list = byPerson.get(r.profile_id)
    if (list) list.push(r)
    else byPerson.set(r.profile_id, [r])
  }
  for (const rows of byPerson.values()) {
    const first = rows[0]!
    const items: ReminderItem[] = rows.map((r) => ({
      kind: r.kind as ReminderItem['kind'],
      billName: r.bill_name,
      dueDate: r.due_date,
      amountCents: Number(r.amount_cents),
    }))
    try {
      const { subject, text } = buildReminderEmail(items, deps.appUrl)
      await deps.send({ to: first.email, subject, text })
      out.emails++
    } catch {
      // Never log the address or the SMTP error text.
      out.failed++
      console.error('daily: send failed')
      try {
        const rel = await deps.release(
          first.profile_id,
          first.local_date,
          rows.map((r) => r.entry_id),
          rows.map((r) => r.kind),
        )
        if (rel.error) console.error('daily: release failed')
      } catch {
        console.error('daily: release failed')
      }
    }
  }
  out.count = byPerson.size
  out.reminders = claimedRows.length
}

// One email per recipient row. A failed send gives back that row's scope,
// once per scope per run even if several owners of a household failed.
async function sendHeadUps(
  deps: RunDeps,
  rows: ClaimedHeadUp[],
): Promise<{ sent: number; failed: number }> {
  let sent = 0
  let failed = 0
  const released = new Set<string>()
  for (const r of rows) {
    try {
      const { subject, text } = buildHeadsUpFor(r, deps.appUrl)
      await deps.send({ to: r.email, subject, text })
      sent++
    } catch {
      failed++
      console.error('daily: heads-up send failed')
      const household = r.scope === 'household' ? r.household_id : null
      const profile = r.scope === 'household' ? null : r.profile_id
      const key = household ? `h:${household}` : `p:${profile}`
      if (released.has(key)) continue
      released.add(key)
      try {
        const rel = await deps.releaseHeadsUp(household, profile)
        if (rel.error) console.error('daily: heads-up release failed')
      } catch {
        console.error('daily: heads-up release failed')
      }
    }
  }
  return { sent, failed }
}

function buildHeadsUpFor(r: ClaimedHeadUp, appUrl: string): { subject: string; text: string } {
  return buildHeadsUpEmail(
    r.scope === 'household' ? 'household' : 'personal',
    r.household_name,
    String(r.removal_month).slice(0, 10),
    appUrl,
  )
}
