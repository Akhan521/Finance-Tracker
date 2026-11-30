import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { newUser, sleep, sql } from '../helpers/db.ts';

// The job is created by supabase/seed.sql locally (CI's db reset applies it)
// and by hand from docs/operations.md in production.
const PLACEHOLDER = (() => {
  const text = readFileSync(new URL('../../supabase/functions/.env.example', import.meta.url), 'utf8');
  const m = /^CRON_SECRET=(.*)$/m.exec(text);
  if (!m || !m[1]) throw new Error('CRON_SECRET missing from .env.example');
  return m[1].trim();
})();

async function jobCommand(): Promise<string> {
  const [job] = await sql`select command from cron.job where jobname = 'reminders-daily'`;
  expect(job).toBeDefined();
  return job!.command as string;
}

describe('extensions', () => {
  test('pg_cron and pg_net are installed, pg_net in the extensions schema', async () => {
    const rows = await sql`
      select e.extname, n.nspname from pg_extension e
        join pg_namespace n on n.oid = e.extnamespace
       where e.extname in ('pg_cron', 'pg_net')`;
    const by = Object.fromEntries(rows.map((r) => [r.extname as string, r.nspname as string]));
    expect(by['pg_cron']).toBeDefined();
    expect(by['pg_net']).toBe('extensions');
  });
});

describe('the reminders-daily job', () => {
  test('exists, runs at 16:00 UTC every day, and is active', async () => {
    const [job] = await sql`select schedule, active from cron.job where jobname = 'reminders-daily'`;
    expect(job).toBeDefined();
    expect(job!.schedule).toBe('0 16 * * *');
    expect(job!.active).toBe(true);
  });

  test('holds no secret and no URL: both come from Vault at run time', async () => {
    const cmd = await jobCommand();
    expect(cmd).toContain('timeout_milliseconds := 60000');
    expect(cmd).toContain('x-cron-secret');
    expect(cmd).toContain('vault.decrypted_secrets');
    // No URL literal (the function names http_post is fine).
    expect(cmd).not.toMatch(/https?:\/\//);
    expect(cmd).not.toContain(PLACEHOLDER);
  });
});

describe('clients cannot reach cron, net or vault', () => {
  // Supabase's event triggers grant API roles access to net (and EXECUTE on
  // some cron functions through PUBLIC), and postgres cannot revoke that. What
  // keeps clients out is that the API never exposes those schemas.
  test.each(['anon', 'authenticated'])('%s has no usage on cron or vault', async (role) => {
    for (const s of ['cron', 'vault']) {
      const [r] = await sql`select has_schema_privilege(${role}, ${s}, 'usage') as v`;
      expect(r!.v, `${role} usage on ${s}`).toBe(false);
    }
  });

  test('the API exposes only public and graphql_public', () => {
    const toml = readFileSync(new URL('../../supabase/config.toml', import.meta.url), 'utf8');
    const api = /^\[api\]([\s\S]*?)(?=^\[)/m.exec(toml)?.[1] ?? '';
    const m = /^schemas\s*=\s*\[(.*?)\]/m.exec(api);
    expect(m).not.toBeNull();
    const schemas = [...m![1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    expect(schemas.sort()).toEqual(['graphql_public', 'public']);
  });

  test('no function or view in public or graphql_public mentions net. or cron.', async () => {
    const fns = await sql`
      select n.nspname || '.' || p.proname as name, p.prosrc as src from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
       where n.nspname in ('public', 'graphql_public')`;
    const views = await sql`
      select n.nspname || '.' || c.relname as name, pg_get_viewdef(c.oid) as src from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname in ('public', 'graphql_public') and c.relkind in ('v', 'm')`;
    // Catches net.x, "net".x and cron.x (and the quoted forms).
    const re = /(^|[^\w])"?(net|cron)"?\s*\./i;
    const bad = [...fns, ...views].filter((r) => re.test(r.src as string)).map((r) => r.name);
    expect(bad).toEqual([]);
  });

  const API_URL = process.env.TEST_API_URL!;
  const KEY = process.env.TEST_PUBLISHABLE_KEY!;

  async function actors(): Promise<{ label: string; token: string | null }[]> {
    const user = await newUser();
    const { data } = await user.client.auth.getSession();
    return [
      { label: 'anon', token: null },
      { label: 'signed-in user', token: data.session!.access_token },
    ];
  }

  const headersFor = (token: string | null, extra: Record<string, string>) => ({
    apikey: KEY,
    Authorization: `Bearer ${token ?? KEY}`,
    ...extra,
  });

  test('REST refuses the net and cron schemas (no data comes back)', async () => {
    for (const { label, token } of await actors()) {
      const probes: { name: string; res: Response }[] = [
        {
          name: 'rpc net.http_post',
          res: await fetch(`${API_URL}/rest/v1/rpc/http_post`, {
            method: 'POST',
            headers: headersFor(token, { 'Content-Profile': 'net', 'Content-Type': 'application/json' }),
            body: JSON.stringify({ url: 'http://kong:8000/functions/v1/daily' }),
          }),
        },
        {
          name: 'net._http_response',
          res: await fetch(`${API_URL}/rest/v1/_http_response?select=*`, {
            headers: headersFor(token, { 'Accept-Profile': 'net' }),
          }),
        },
        {
          name: 'net.http_request_queue',
          res: await fetch(`${API_URL}/rest/v1/http_request_queue?select=*`, {
            headers: headersFor(token, { 'Accept-Profile': 'net' }),
          }),
        },
        {
          name: 'cron.job',
          res: await fetch(`${API_URL}/rest/v1/job?select=*`, {
            headers: headersFor(token, { 'Accept-Profile': 'cron' }),
          }),
        },
        {
          name: 'cron.job_run_details',
          res: await fetch(`${API_URL}/rest/v1/job_run_details?select=*`, {
            headers: headersFor(token, { 'Accept-Profile': 'cron' }),
          }),
        },
      ];
      for (const { name, res } of probes) {
        const text = await res.text();
        expect(res.status, `${label}: ${name}`).toBe(406);
        expect((JSON.parse(text) as { code?: string }).code, `${label}: ${name}`).toBe('PGRST106');
        expect(text, `${label}: ${name}`).not.toMatch(/jobname|command|status_code|request_id/);
      }
      // Control: the same auth reads a public table fine, so the 406s above
      // are about the schema, not about a broken request.
      // (anon holds no privilege on bills, so only the signed-in user has one.)
      if (token) {
        const control = await fetch(`${API_URL}/rest/v1/bills?select=id&limit=1`, {
          headers: headersFor(token, {}),
        });
        expect(control.status, `${label}: control`).toBe(200);
      }
    }
  });

  describe('GraphQL', () => {
    // pg_graphql is not enabled locally or in CI, so turn it on for this block
    // only, and drop it again only if this block turned it on.
    let created = false;
    beforeAll(async () => {
      const [r] = await sql`select count(*)::int n from pg_extension where extname = 'pg_graphql'`;
      if (r!.n === 0) {
        await sql`create extension pg_graphql`;
        created = true;
      }
    });
    afterAll(async () => {
      if (created) await sql`drop extension pg_graphql cascade`;
    });

    const gql = async (token: string | null, query: string) => {
      const res = await fetch(`${API_URL}/graphql/v1`, {
        method: 'POST',
        headers: headersFor(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ query }),
      });
      return { status: res.status, body: (await res.json()) as { data?: unknown; errors?: { message: string }[] } };
    };

    test('control: a signed-in user can read their own entries through GraphQL', async () => {
      const [, user] = await actors();
      const { status, body } = await gql(user!.token, '{ entriesCollection(first: 1) { edges { node { id } } } }');
      expect(status).toBe(200);
      expect(body.errors).toBeUndefined();
      expect((body.data as { entriesCollection?: unknown }).entriesCollection).toBeDefined();
    });

    // The two net table probes are defense in depth only: those tables have no
    // primary key, and pg_graphql only reflects tables with one. The proof is
    // carried by jobCollection, job_run_detailsCollection and the http_post /
    // http_get mutations (volatile functions appear under Mutation).
    const NEGATIVE = [
      '{ http_request_queueCollection(first: 1) { edges { node { id } } } }',
      '{ _http_responseCollection(first: 1) { edges { node { id } } } }',
      '{ jobCollection(first: 1) { edges { node { jobid } } } }',
      '{ job_run_detailsCollection(first: 1) { edges { node { jobid } } } }',
      'mutation { http_post(url: "http://example.com") }',
      'mutation { http_get(url: "http://example.com") }',
    ];

    test('net and cron objects are Unknown field for anon and for a signed-in user', async () => {
      for (const { label, token } of await actors()) {
        for (const q of NEGATIVE) {
          const { body } = await gql(token, q);
          expect(body.errors?.[0]?.message, `${label}: ${q}`).toMatch(/Unknown field/);
          expect(body.data ?? null, `${label}: ${q}`).toBeNull();
        }
      }
    });
  });
});

describe('running the stored command', () => {
  test('posts to the daily function and gets 200 with a counts-only body', async () => {
    const cmd = await jobCommand();
    const [{ request_id: id }] = (await sql.unsafe(cmd)) as unknown as [{ request_id: number }];
    expect(Number(id)).toBeGreaterThan(0);

    let row: { status_code: number | null; content: string | null; error_msg: string | null } | undefined;
    for (let i = 0; i < 100 && !row; i++) {
      await sleep(500);
      const [r] = await sql`
        select status_code, content, error_msg from net._http_response where id = ${id}`;
      if (r && (r.status_code !== null || r.error_msg !== null)) {
        row = r as unknown as NonNullable<typeof row>;
      }
    }
    expect(row, 'no response recorded for the request').toBeDefined();
    expect(row!.error_msg).toBeNull();
    expect(row!.status_code).toBe(200);
    const body = JSON.parse(row!.content!) as Record<string, unknown>;
    for (const v of Object.values(body)) {
      expect(['number', 'boolean']).toContain(typeof v);
    }
  }, 90_000);
});
