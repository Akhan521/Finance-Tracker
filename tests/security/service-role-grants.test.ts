import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

// Production has "Automatically expose new tables" off, so a function the
// service key calls works only with an explicit grant. Locally, default ACLs
// hide a forgotten grant, so these tests read the migration SQL instead.

const dir = new URL('../../supabase/migrations/', import.meta.url);
const allSql = () =>
  readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => readFileSync(new URL(f, dir), 'utf8'))
    .join('\n');

/** Names of the functions listed in every `grant execute on function ... to service_role` statement. */
export function serviceRoleGrants(sqlText: string): string[] {
  const noComments = sqlText.replace(/--[^\n]*/g, '');
  const names: string[] = [];
  const re = /grant\s+execute\s+on\s+function\s+([^;]*?)\s+to\s+([^;]*);/gi;
  for (const m of noComments.matchAll(re)) {
    if (!/\bservice_role\b/i.test(m[2]!)) continue;
    for (const f of m[1]!.matchAll(/(?:public\.)?([a-z_][a-z0-9_]*)\s*\(/gi)) names.push(f[1]!);
  }
  return names;
}

describe('service_role grants are explicit', () => {
  const SERVICE_FUNCTIONS = [
    'claim_reminders',
    'release_reminders',
    'record_job_run',
    'claim_heads_ups',
    'release_heads_up',
  ];

  test.each(SERVICE_FUNCTIONS)('%s has an explicit grant execute ... to service_role', (fn) => {
    expect(serviceRoleGrants(allSql())).toContain(fn);
  });

  test('the matcher bites: a function dropped from a multi-function grant is not found', () => {
    const full = `grant execute on function
      public.a_fn(timestamptz), public.b_fn(uuid, date, uuid[], text[]),
      public.c_fn(text, boolean, text)
      to service_role;`;
    expect(serviceRoleGrants(full)).toEqual(['a_fn', 'b_fn', 'c_fn']);
    expect(serviceRoleGrants(full.replace('public.b_fn(uuid, date, uuid[], text[]),', ''))).toEqual(['a_fn', 'c_fn']);
    // Granting to another role, or only mentioning it in a comment, does not count.
    expect(serviceRoleGrants('grant execute on function public.a_fn(int) to authenticated;')).toEqual([]);
    expect(serviceRoleGrants('-- grant execute on function public.a_fn(int) to service_role;')).toEqual([]);
  });
});
