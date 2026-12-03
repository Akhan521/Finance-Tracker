// The daily reminder email (plain text). Pure, no imports, so unit tests can
// import it. Nothing here ever sees a last-4, nickname or pay link: the claim
// does not return them.
export type ReminderItem = {
  kind: 'lead' | 'due' | 'overdue'
  billName: string
  dueDate: string // YYYY-MM-DD
  amountCents: number
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// 'Mon D' read straight from YYYY-MM-DD; new Date() would shift by time zone.
function shortDate(iso: string): string {
  const [, m, d] = iso.split('-')
  return `${MONTHS[Number(m) - 1] ?? '?'} ${Number(d)}`
}

// This file's own copy of the app's formatCents (src/lib/money.ts); a unit
// test checks they agree. '$412', '$86.50', '$1,980'.
function money(cents: number): string {
  const abs = Math.abs(Math.trunc(cents))
  const dollars = Math.floor(abs / 100)
  const rem = abs % 100
  const grouped = String(dollars).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${cents < 0 ? '-' : ''}$${grouped}${rem === 0 ? '' : `.${String(rem).padStart(2, '0')}`}`
}

// Names go through verbatim except every line-break-like character (CR, LF,
// tab, VT, FF, NEL, LS, PS), so a name never adds a line.
const oneLine = (s: string) => s.replace(/[\r\n\t\v\f\u0085\u2028\u2029]/g, ' ')

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const ORDER: Record<ReminderItem['kind'], number> = { overdue: 0, due: 1, lead: 2 }

function line(i: ReminderItem): string {
  const name = oneLine(i.billName)
  const amount = money(i.amountCents)
  if (i.kind === 'due') return `Due today: ${name}, ${amount}`
  if (i.kind === 'lead') return `Due ${shortDate(i.dueDate)}: ${name}, ${amount}`
  return `Overdue since ${shortDate(i.dueDate)}: ${name}, ${amount}`
}

export function buildReminderEmail(
  items: ReminderItem[],
  appUrl: string,
): { subject: string; text: string } {
  const sorted = [...items].sort(
    (a, b) =>
      ORDER[a.kind] - ORDER[b.kind] ||
      cmp(a.dueDate, b.dueDate) ||
      // Not localeCompare: ICU locale data can differ between Deno and Node.
      cmp(a.billName.toLowerCase(), b.billName.toLowerCase()) ||
      cmp(a.billName, b.billName),
  )
  const n = items.length
  return {
    subject: `Bills: ${n} ${n === 1 ? 'reminder' : 'reminders'} for today`,
    text: [...sorted.map(line), '', appUrl, '', 'Turn reminders off in Settings.', ''].join('\n'),
  }
}

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
]

// 'December 2023' read straight from YYYY-MM-DD; new Date() would shift by time zone.
// Throws on anything else, so a bad value fails that send (and the scope is
// released for a retry) instead of emailing broken text.
function monthYear(iso: string): string {
  const m = /^(\d{4})-(0[1-9]|1[0-2])-\d{2}$/.exec(iso)
  if (!m) throw new Error('bad month')
  return `${MONTH_NAMES[Number(m[2]) - 1]} ${Number(m[1])}`
}

// The heads-up before old history is removed (plain text). It never says
// "next month": shortening a window can make the nightly cleanup remove data
// the same night. Only the household name and the month come from the database.
export function buildHeadsUpEmail(
  scope: 'household' | 'personal',
  householdName: string | null,
  removalMonth: string,
  appUrl: string,
): { subject: string; text: string } {
  const month = monthYear(removalMonth)
  const copy = 'To keep a copy, open Settings and tap "Export to spreadsheet".'
  const lines =
    scope === 'household'
      ? [
          `${oneLine(householdName ?? '')} keeps bill history for a set time. Bills and payments from ${month} and earlier will be removed soon.`,
          '',
          copy,
          'To keep history longer, change "Keep history for" on the Household screen.',
          '',
          appUrl,
          '',
          `You're getting this because you're an owner of ${oneLine(householdName ?? '')}.`,
          '',
        ]
      : [
          `Your personal bills and payments from ${month} and earlier will be removed soon.`,
          '',
          copy,
          'To keep history longer, change "Keep history for" in Settings.',
          '',
          appUrl,
          '',
        ]
  return { subject: 'Bills: old bill history will be removed soon', text: lines.join('\n') }
}
