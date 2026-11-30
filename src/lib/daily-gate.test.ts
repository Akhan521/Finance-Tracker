import { describe, expect, test } from 'vitest';
import { checkCronSecret } from '../../supabase/functions/daily/gate.ts';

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
