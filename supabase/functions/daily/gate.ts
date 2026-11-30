// The auth gate of the daily function, pure (no Deno globals) so tests can
// import it. There is no JWT check on this function, so this is the only gate.
export const MIN_SECRET_LENGTH = 32

export type GateResult = 'ok' | 'unauthorized' | 'misconfigured'

/**
 * 'misconfigured' when the env secret is missing or too short (fail closed:
 * never compare against an empty secret). Otherwise both values are hashed
 * so the compare is over fixed-length digests, and every byte is compared
 * with no early exit.
 */
export async function checkCronSecret(
  given: string | null,
  expected: string | undefined,
): Promise<GateResult> {
  if (!expected || expected.length < MIN_SECRET_LENGTH) return 'misconfigured'
  const enc = new TextEncoder()
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(given ?? '')),
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
  ])
  const x = new Uint8Array(a)
  const y = new Uint8Array(b)
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!
  return diff === 0 && given !== null ? 'ok' : 'unauthorized'
}

// The link in the email: https, or plain http only for the local stack. The
// host is matched whole (so http://localhost.example.com is refused).
const APP_URL_OK = /^(https:\/\/[^\s/]\S*|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/\S*)?)$/

export function appUrlOk(url: string | undefined): boolean {
  return !!url && APP_URL_OK.test(url)
}
