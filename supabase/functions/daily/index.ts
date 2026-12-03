// POST /functions/v1/daily
//
// The daily reminder job (D29), called by the cron job with the header
// x-cron-secret. There is NO JWT check (verify_jwt = false), so that header is
// the only gate: it fails closed, compares in constant time, and the response
// carries no CORS headers (server to server). The secret key is used for the
// claim, release and record calls only. Responses, logs and the recorded
// summary hold counts only, never names, emails or ids.
import { createClient } from 'npm:@supabase/supabase-js@2.118.0'
import { sendEmail } from '../_shared/email.ts'
import { appUrlOk, checkCronSecret } from './gate.ts'
import { resolveKeys } from './keys.ts'
import { type ClaimedHeadUp, type ClaimedRow, runReminders } from './run.ts'

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' })

  const gate = await checkCronSecret(req.headers.get('x-cron-secret'), Deno.env.get('CRON_SECRET'))
  if (gate === 'misconfigured') {
    console.error('daily: CRON_SECRET is missing or too short')
    return json(500, { error: 'server_error' })
  }
  if (gate === 'unauthorized') return json(401, { error: 'unauthorized' })

  const cfg = resolveKeys((name) => Deno.env.get(name))
  const appUrl = Deno.env.get('APP_URL') ?? ''
  if (!cfg || !appUrl) {
    console.error('daily: missing environment')
    return json(500, { error: 'server_error' })
  }
  // The link in every email comes from APP_URL: https, or http for localhost only.
  if (!appUrlOk(appUrl)) {
    console.error('daily: APP_URL is not an acceptable address')
    return json(500, { error: 'server_error' })
  }
  // The client and the run both sit inside the try, so any throw (even from
  // createClient) reaches the catch-all instead of Deno's default error log.
  let record: ((job: string, ok: boolean, detail: string) => Promise<{ error: boolean }>) | undefined
  let result
  try {
    const admin = createClient(cfg.url, cfg.secret, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
    record = async (job, ok, detail) => {
      const { error } = await admin.rpc('record_job_run', { p_job: job, p_ok: ok, p_detail: detail })
      return { error: error !== null }
    }
    result = await runReminders({
      appUrl,
      now: () => new Date(),
      claim: async (now) => {
        const { data, error } = await admin.rpc('claim_reminders', { p_now: now.toISOString() })
        return { rows: (data ?? []) as ClaimedRow[], error: error !== null }
      },
      claimHeadsUps: async (now) => {
        const { data, error } = await admin.rpc('claim_heads_ups', { p_now: now.toISOString() })
        return { rows: (data ?? []) as ClaimedHeadUp[], error: error !== null }
      },
      releaseHeadsUp: async (household, profile) => {
        const { error } = await admin.rpc('release_heads_up', {
          p_household: household,
          p_profile: profile,
        })
        return { error: error !== null }
      },
      send: sendEmail,
      release: async (profile, localDate, entryIds, kinds) => {
        const { error } = await admin.rpc('release_reminders', {
          p_profile: profile,
          p_local_date: localDate,
          p_entry_ids: entryIds,
          p_kinds: kinds,
        })
        return { error: error !== null }
      },
      record,
    })
  } catch {
    // Never log the error object or message: it could carry data.
    console.error('daily: run failed unexpectedly')
    try {
      await record?.('reminders', false, 'run_failed')
    } catch {
      // Ignore: the 500 below already tells the caller.
    }
    return json(500, { error: 'server_error' })
  }

  const { recordFailed, headUps, headUpFailed, ...counts } = result
  return json(result.ok && !recordFailed ? 200 : 500, {
    ...counts,
    heads_ups: headUps,
    heads_up_failed: headUpFailed,
  })
})
