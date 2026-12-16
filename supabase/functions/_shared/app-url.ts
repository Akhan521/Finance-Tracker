// The app's own address (APP_URL), used for the link in emails. Pure (no Deno
// globals) so tests can import it.
//
// https anywhere, or plain http only for the local stack. The host is matched
// whole, so look-alikes such as http://localhost.example.com or
// http://localhost@evil.example.com are refused. The daily function keeps an
// identical copy in daily/gate.ts (deployed separately); src/lib/app-url.test.ts
// checks that both give the same answer.
const APP_URL_OK = /^(https:\/\/[^\s/]\S*|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/\S*)?)$/

export function appUrlOk(url: string | undefined): boolean {
  return !!url && APP_URL_OK.test(url)
}
