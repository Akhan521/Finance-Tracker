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
