// The whole run logic of the daily reminder job, with its dependencies
// injected so unit tests can fake them. No Deno globals; the only import is
// the pure email builder. Summaries and results hold COUNTS ONLY: never a
// name, email, bill name or id (the repo is public and logs are shared).
import { buildReminderEmail, type ReminderItem } from '../_shared/reminder-email.ts'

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

export type RunDeps = {
  appUrl: string
  now: () => Date
  claim: (now: Date) => Promise<{ rows: ClaimedRow[]; error: boolean }>
  send: (msg: { to: string; subject: string; text: string }) => Promise<void>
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
  let claimed: { rows: ClaimedRow[]; error: boolean }
  try {
    claimed = await deps.claim(deps.now())
  } catch {
    claimed = { rows: [], error: true }
  }
  if (claimed.error) {
    console.error('daily: claim failed')
    const rec = await safeRecord('reminders', false, 'claim_failed')
    return { ok: false, people: 0, emails: 0, failed: 0, reminders: 0, recordFailed: rec.error }
  }

  const byPerson = new Map<string, ClaimedRow[]>()
  for (const r of claimed.rows) {
    const list = byPerson.get(r.profile_id)
    if (list) list.push(r)
    else byPerson.set(r.profile_id, [r])
  }

  let emails = 0
  let failed = 0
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
      emails++
    } catch {
      // Never log the address or the SMTP error text.
      failed++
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

  const people = byPerson.size
  const reminders = claimed.rows.length
  const ok = failed === 0
  const detail = `people=${people} emails=${emails} failed=${failed} reminders=${reminders}`
  const rec = await safeRecord('reminders', ok, detail)
  if (rec.error) console.error('daily: recording the run failed')
  return { ok, people, emails, failed, reminders, recordFailed: rec.error }
}
