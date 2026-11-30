import { describe, expect, test } from 'vitest';
import { appUrlOk, checkCronSecret } from '../../supabase/functions/daily/gate.ts';

const SECRET = 'a'.repeat(31) + 'b'; // exactly 32 characters

describe('checkCronSecret', () => {
  test('a missing or empty env secret is misconfigured, even with an empty header', async () => {
    expect(await checkCronSecret('', undefined)).toBe('misconfigured');
    expect(await checkCronSecret('', '')).toBe('misconfigured');
    expect(await checkCronSecret(null, undefined)).toBe('misconfigured');
  });

  test('a 31 character env secret is misconfigured, 32 is accepted', async () => {
    const short = SECRET.slice(0, 31);
    expect(await checkCronSecret(short, short)).toBe('misconfigured');
    expect(await checkCronSecret(SECRET, SECRET)).toBe('ok');
  });

  test('a missing or empty header is unauthorized', async () => {
    expect(await checkCronSecret(null, SECRET)).toBe('unauthorized');
    expect(await checkCronSecret('', SECRET)).toBe('unauthorized');
  });

  test('wrong and near-miss headers are unauthorized', async () => {
    expect(await checkCronSecret('wrong', SECRET)).toBe('unauthorized');
    expect(await checkCronSecret('a'.repeat(32), SECRET)).toBe('unauthorized');
    expect(await checkCronSecret(SECRET.slice(0, 31), SECRET)).toBe('unauthorized');
    expect(await checkCronSecret(`${SECRET}x`, SECRET)).toBe('unauthorized');
    expect(await checkCronSecret(` ${SECRET}`, SECRET)).toBe('unauthorized');
  });

  test('the correct header is ok', async () => {
    expect(await checkCronSecret(SECRET, SECRET)).toBe('ok');
  });
});

describe('appUrlOk', () => {
  test('https and local http are accepted', () => {
    expect(appUrlOk('https://bills.example.com')).toBe(true);
    expect(appUrlOk('http://localhost:5173')).toBe(true);
    expect(appUrlOk('http://127.0.0.1')).toBe(true);
    expect(appUrlOk('http://127.0.0.1:5173/app')).toBe(true);
  });

  test('plain http elsewhere, empty, missing and other schemes are refused', () => {
    expect(appUrlOk('http://bills.example.com')).toBe(false);
    expect(appUrlOk('http://localhost.example.com')).toBe(false);
    expect(appUrlOk('http://localhost@evil.example.com')).toBe(false);
    expect(appUrlOk('')).toBe(false);
    expect(appUrlOk(undefined)).toBe(false);
    expect(appUrlOk('javascript:alert(1)')).toBe(false);
    expect(appUrlOk('https://')).toBe(false);
    expect(appUrlOk('https://a b')).toBe(false);
  });
});
