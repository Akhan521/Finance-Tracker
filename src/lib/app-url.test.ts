import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { appUrlOk } from '../../supabase/functions/_shared/app-url.ts';
import { appUrlOk as dailyAppUrlOk } from '../../supabase/functions/daily/gate.ts';

// The app address (APP_URL) is the link in every invite and reminder email.
const GOOD = ['https://bills.example.com', 'https://bills.example.com/', 'http://localhost', 'http://localhost:5173', 'http://127.0.0.1', 'http://127.0.0.1:5173/app'];
const BAD = [
  'http://bills.example.com', // plain http off this machine
  'http://localhost.example.com', // looks like localhost, is not
  'http://localhost@evil.example.com', // user-info trick
  'http://localhostevil.com',
  'http://localhost-evil.com',
  'http://localhost?@evil.com',
  'http://127.0.0.1.evil.com',
  'http://localhost:5173@evil.com',
  '',
  'javascript:alert(1)',
  'https://',
  'https://a b',
  'ftp://bills.example.com',
];

describe('the shared APP_URL rule', () => {
  test.each(GOOD)('accepts %s', (url) => expect(appUrlOk(url)).toBe(true));
  test.each(BAD)('refuses %j', (url) => expect(appUrlOk(url)).toBe(false));
  test('refuses a missing value', () => expect(appUrlOk(undefined)).toBe(false));

  test('the daily function (deployed with its own copy) agrees on every case', () => {
    for (const url of [...GOOD, ...BAD]) expect(dailyAppUrlOk(url), url).toBe(appUrlOk(url));
  });

  test("the daily function's copy of the rule is the same text, so it cannot drift", () => {
    const rule = (file: string) => {
      const text = readFileSync(join(import.meta.dirname, '../../supabase/functions', file), 'utf8');
      return text.match(/^const APP_URL_OK = (.+)$/m)?.[1];
    };
    expect(rule('_shared/app-url.ts')).toBeTruthy();
    expect(rule('daily/gate.ts')).toBe(rule('_shared/app-url.ts'));
  });
});

describe('the invite function', () => {
  const src = readFileSync(join(import.meta.dirname, '../../supabase/functions/invite/index.ts'), 'utf8');

  test('uses the shared rule', () => {
    expect(src).toMatch(/import \{ appUrlOk \} from '\.\.\/_shared\/app-url\.ts'/);
    expect(src).toMatch(/if \(!appUrlOk\(appUrl\)\)/);
  });

  test('no longer has its own looser rule', () => {
    expect(src).not.toMatch(/APP_URL_OK/);
    expect(src).not.toMatch(/localhost\\b/);
  });
});
