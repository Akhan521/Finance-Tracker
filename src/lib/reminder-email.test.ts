import { describe, expect, test } from 'vitest';
import { buildReminderEmail, type ReminderItem } from '../../supabase/functions/_shared/reminder-email.ts';
import { formatCents } from './money.ts';

const item = (o: Partial<ReminderItem> = {}): ReminderItem => ({
  kind: 'due',
  billName: 'Car payment',
  dueDate: '2030-01-14',
  amountCents: 41200,
  ...o,
});

describe('buildReminderEmail', () => {
  test('subject counts the reminders and never names a bill', () => {
    expect(buildReminderEmail([item()], 'https://x').subject).toBe('Bills: 1 reminder for today');
    const two = buildReminderEmail([item(), item({ billName: 'Secret bill' })], 'https://x');
    expect(two.subject).toBe('Bills: 2 reminders for today');
    expect(two.subject).not.toContain('Secret');
  });

  test('one email lists all items, overdue first, then due today, then upcoming', () => {
    const { text } = buildReminderEmail(
      [
        item({ kind: 'lead', billName: 'Electric', dueDate: '2030-10-30', amountCents: 8600 }),
        item({ kind: 'overdue', billName: 'Visa', dueDate: '2030-10-24', amountCents: 3500 }),
        item({ kind: 'due', billName: 'Car payment', amountCents: 41200 }),
      ],
      'https://app.example',
    );
    expect(text).toBe(
      [
        'Overdue since Oct 24: Visa, $35',
        'Due today: Car payment, $412',
        'Due Oct 30: Electric, $86',
        '',
        'https://app.example',
        '',
        'Turn reminders off in Settings.',
        '',
      ].join('\n'),
    );
  });

  test('within a group items sort by due date, then bill name', () => {
    const { text } = buildReminderEmail(
      [
        item({ kind: 'lead', billName: 'Zed', dueDate: '2030-02-01' }),
        item({ kind: 'lead', billName: 'Beta', dueDate: '2030-02-03' }),
        item({ kind: 'lead', billName: 'Alpha', dueDate: '2030-02-03' }),
      ],
      'https://x',
    );
    const lines = text.split('\n');
    expect(lines.slice(0, 3)).toEqual([
      'Due Feb 1: Zed, $412',
      'Due Feb 3: Alpha, $412',
      'Due Feb 3: Beta, $412',
    ]);
  });

  test('dates are read from the string with no time zone shift', () => {
    const { text } = buildReminderEmail([item({ kind: 'lead', dueDate: '2030-01-03' })], 'https://x');
    expect(text).toContain('Due Jan 3: ');
  });

  test('bill names go through as plain text, unchanged', () => {
    const { text } = buildReminderEmail([item({ billName: '<b>Visa</b> =1+1' })], 'https://x');
    expect(text).toContain('<b>Visa</b> =1+1');
  });

  test('CR, LF and tab in a name become spaces so a name cannot add lines', () => {
    const { text } = buildReminderEmail([item({ billName: 'A\r\nBcc: x\tB' })], 'https://x');
    expect(text).toContain('Due today: A  Bcc: x B, $412');
    expect(text.split('\n')).toHaveLength(6);
  });

  test('has no last-4 style fields: only name, date and amount per line', () => {
    const { text } = buildReminderEmail([item()], 'https://x');
    expect(text.split('\n')[0]).toBe('Due today: Car payment, $412');
  });

  test('amounts follow the app formatCents rules', () => {
    for (const cents of [0, 5, 100, 8650, 41200, 198000, 99999999, 100000, 12345]) {
      const { text } = buildReminderEmail([item({ amountCents: cents })], 'https://x');
      expect(text.split('\n')[0]).toBe(`Due today: Car payment, ${formatCents(cents)}`);
    }
  });

  test.each([['\r'], ['\n'], ['\t'], ['\v'], ['\f'], ['\u0085'], ['\u2028'], ['\u2029']])(
    'the line break character %j in a name becomes a space',
    (ch) => {
      const { text } = buildReminderEmail([item({ billName: `A${ch}B` })], 'https://x');
      expect(text.split('\n')[0]).toBe('Due today: A B, $412');
      expect(text.split(/[\r\v\f\u0085\u2028\u2029]/)).toHaveLength(1);
    },
  );

  test('names sort case-insensitively, with the raw name as a tiebreak', () => {
    const { text } = buildReminderEmail(
      [
        item({ billName: 'Zebra' }),
        item({ billName: 'apple' }),
        item({ billName: 'Apple' }),
        item({ billName: 'banana' }),
      ],
      'https://x',
    );
    expect(text.split('\n').slice(0, 4)).toEqual([
      'Due today: Apple, $412',
      'Due today: apple, $412',
      'Due today: banana, $412',
      'Due today: Zebra, $412',
    ]);
  });
});
