import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';

const root = resolve(__dirname, '../..');
const paths = {
  test: 'src/lib/weekly-backup-scripts.test.ts',
  run: 'scripts/weekly-backup.sh',
  install: 'scripts/install-weekly-backup.sh',
  plist: 'ops/launchd/weekly-backup.plist.template',
  lib: 'scripts/lib-db-url.sh',
};
const read = (p: string) => readFileSync(resolve(root, p), 'utf8');
const run = read(paths.run);
const install = read(paths.install);
const plist = read(paths.plist);
// Executable lines only: a commented-out flag must not satisfy a test.
const code = run
  .split('\n')
  .filter((l) => !/^\s*#/.test(l))
  .join('\n');

const parse = (url: string) => {
  const r = spawnSync(
    'bash',
    ['-c', 'source "$1"; parse_db_url "$2"; rc=$?; echo "$rc|$DB_HOST|$DB_PORT|$DB_USER|$DB_NAME"', '_', resolve(root, paths.lib), url],
    { encoding: 'utf8' },
  );
  return r.stdout.trim();
};

describe('shell syntax', () => {
  test.each([paths.run, paths.install, paths.lib])('%s passes bash -n', (p) => {
    const r = spawnSync('bash', ['-n', resolve(root, p)], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
});

describe('weekly-backup.sh', () => {
  test('is strict and never traces', () => {
    expect(run.split('\n')[0]).toBe('#!/bin/bash');
    expect(run).toContain('set -euo pipefail');
    expect(run).toContain('umask 077');
    expect(code).not.toMatch(/set\s+-[a-z]*x/);
    expect(code).not.toMatch(/xtrace/);
  });

  test('pg_dump takes only public and auth data, without the live sign-in tables', () => {
    expect(code).toContain('--data-only');
    expect(code).toContain('--schema=public');
    expect(code).toContain('--schema=auth');
    expect(code).toContain('--no-owner');
    expect(code).toContain('--no-privileges');
    expect(code).toMatch(/--exclude-table=auth\.schema_migrations/);
    for (const t of [
      'sessions',
      'refresh_tokens',
      'one_time_tokens',
      'flow_state',
      'audit_log_entries',
      'mfa_amr_claims',
      'mfa_challenges',
    ]) {
      expect(code).toMatch(new RegExp(`--exclude-table-data=auth\\.${t}\\b`));
    }
  });

  test('reads all five Keychain items and the public recipient file', () => {
    for (const s of [
      'bills-backup-db-url',
      'bills-backup-db-password',
      'bills-backup-b2-key-id',
      'bills-backup-b2-app-key',
      'bills-backup-b2-bucket',
    ]) {
      expect(run).toContain(s);
    }
    expect(run).toContain('security find-generic-password');
    expect(run).toContain('age-recipient.txt');
  });

  test('secrets travel only in environment variables', () => {
    expect(run).toMatch(/PGPASSWORD=/);
    expect(run).toMatch(/B2_APPLICATION_KEY=/);
    expect(run).toMatch(/B2_APPLICATION_KEY_ID=/);
    expect(run).not.toMatch(/--password/i);
    expect(run).not.toMatch(/account authorize/);
    expect(run).not.toMatch(/\s-W\b/);
  });

  test('secret variables appear only in per-command environment assignments', () => {
    for (const v of ['DB_PASSWORD', 'B2_KEY_ID', 'B2_KEY']) {
      const stripped = code
        .replace(/PGPASSWORD="\$DB_PASSWORD"/g, '')
        .replace(/B2_APPLICATION_KEY_ID="\$B2_KEY_ID"/g, '')
        .replace(/B2_APPLICATION_KEY="\$B2_KEY"/g, '');
      expect(stripped).not.toMatch(new RegExp(`\\$\\{?${v}\\b`));
    }
    expect(code).not.toMatch(/export (PGPASSWORD|B2_APPLICATION_KEY)/);
  });

  test('no log or echo line mentions a secret or live value', () => {
    const lines = code.split('\n').filter((l) => /\b(log|echo|printf|fail|ok|osascript)\b/.test(l));
    for (const l of lines) {
      expect(l).not.toMatch(/\$\{?(DB_URL|BUCKET|DB_PASSWORD|B2_KEY|B2_KEY_ID|DB_HOST|PGPASSWORD)\b/);
    }
  });

  test('b2 login cache lives in the temp dir before any b2 call', () => {
    const info = code.indexOf('export B2_ACCOUNT_INFO="$TMPDIR_RUN/');
    expect(info).toBeGreaterThan(code.indexOf('mktemp -d'));
    expect(info).toBeGreaterThan(-1);
    expect(info).toBeLessThan(code.indexOf('b2 file upload'));
    expect(info).toBeLessThan(code.indexOf('b2 ls'));
  });

  test('connection is bounded and signals count as failures', () => {
    expect(code).toContain('export PGCONNECT_TIMEOUT=30');
    expect(code).not.toContain('PGOPTIONS');
    expect(code).toContain("trap 'exit 143' TERM");
    expect(code).toContain("trap 'exit 130' INT");
    expect(code).toContain("trap 'exit 129' HUP");
  });

  test('verify requires the upload action, the size and the name', () => {
    expect(code).toContain('$2 == "upload" && $5 == s && $NF == n');
  });

  test('age 0.x is rejected by the version check', () => {
    expect(code).toMatch(/\[ "\$amaj" -gt 1 \] \|\| \{ \[ "\$amaj" -eq 1 \] && \[ "\$amin" -ge 3 \]/);
  });

  test('verifies the server certificate and requires SCRAM', () => {
    expect(code).toContain('export PGSSLMODE=verify-full');
    expect(code).toContain('export PGSSLROOTCERT="$CA_FILE"');
    expect(code).toContain('CA_FILE="$HOME/.config/bills/supabase-ca.crt"');
    expect(code).toContain('export PGREQUIREAUTH=scram-sha-256');
    expect(code).not.toMatch(/PGSSLMODE=require/);
    expect(code).not.toContain('PGCHANNELBINDING');
    expect(code).toContain('MISSING: Supabase CA certificate (~/.config/bills/supabase-ca.crt)');
    expect(code).toContain('ok "Supabase CA certificate"');
  });

  test('connection settings are set before the trap and the URL parser', () => {
    const first = code.indexOf('unset PGSERVICE PGSERVICEFILE');
    expect(first).toBeGreaterThan(-1);
    for (const m of ['export PGSSLMODE=verify-full', 'export PGSSLROOTCERT=', 'export PGREQUIREAUTH=', 'export PGCONNECT_TIMEOUT=30']) {
      const i = code.indexOf(m);
      expect(i).toBeGreaterThan(first);
      expect(i).toBeLessThan(code.indexOf('trap on_exit EXIT'));
      expect(i).toBeLessThan(code.indexOf('parse_db_url "$DB_URL"'));
    }
  });

  test('refuses files under 1 KB', () => {
    expect(run).toMatch(/1024/);
    expect(run).toMatch(/too small/i);
  });

  test('records success and failure through record_job_run', () => {
    expect(run).toMatch(/record_job_run\('backup', true, 'bytes=/);
    expect(run).toMatch(/record_job_run\('backup', false, 'failed=/);
    for (const step of ['check', 'dump', 'upload', 'verify', 'record']) {
      expect(run).toContain(`STEP=${step}`);
    }
  });

  test('cleans up its temp directory and supports --check', () => {
    expect(run).toMatch(/trap [^\n]*EXIT/);
    expect(run).toContain('mktemp -d');
    expect(run).toContain('--check');
  });

  test('holds no live identifiers or personal paths', () => {
    expect(run + install + plist).not.toMatch(/\/Users\/[a-z]/i);
    expect(run + install + plist).not.toMatch(/supabase\.co|backblazeb2\.com|workers\.dev/);
  });
});

describe('parse_db_url', () => {
  test('parses a clean URL', () => {
    expect(parse('postgresql://postgres.abc@pooler.example.com:5432/postgres')).toBe(
      '0|pooler.example.com|5432|postgres.abc|postgres',
    );
    expect(parse('postgres://u@h.example:6543/db')).toBe('0|h.example|6543|u|db');
  });
  test('rejects a URL with a password', () => {
    expect(parse('postgresql://postgres.abc:s3cret@pooler.example.com:5432/postgres').split('|')[0]).toBe('2');
    expect(parse('postgresql://postgres.abc:[YOUR-PASSWORD]@pooler.example.com:5432/postgres').split('|')[0]).toBe('2');
    expect(parse('postgresql://postgres.abc:[YOUR-DATABASE-PASSWORD]@pooler.example.com:5432/postgres').split('|')[0]).toBe('2');
    expect(parse('postgresql://postgres.abc:@pooler.example.com:5432/postgres').split('|')[0]).toBe('2');
  });
  test('rejects anything else and parses nothing', () => {
    for (const bad of [
      'mysql://u@h:5432/db',
      'postgresql://h:5432/db',
      'postgresql://u@h/db',
      'postgresql://u@h:5432/db?sslmode=disable',
      'postgresql://u@h:5432/',
      '',
    ]) {
      expect(parse(bad)).toBe('3||||');
    }
  });
});

describe('install-weekly-backup.sh', () => {
  test('fills placeholders, lints, and uses launchctl for the user domain', () => {
    expect(install).toContain('__REPO__');
    expect(install).toContain('__HOME__');
    expect(install).toContain('plutil -lint');
    expect(install).toContain('launchctl bootstrap');
    expect(install).toContain('launchctl bootout');
    expect(install).toContain('--uninstall');
    expect(install).not.toMatch(/sudo/);
    expect(install).toContain('bootout "$DOMAIN/$LABEL"');
    expect(install).toContain('chmod 600 "$LOG"');
  });
});

describe('plist template', () => {
  const doc = new DOMParser().parseFromString(plist, 'application/xml');

  test('is well-formed XML', () => {
    expect(doc.querySelector('parsererror')).toBeNull();
  });

  const dict = (): Record<string, Element> => {
    const kids = Array.from(doc.querySelector('plist > dict')!.children);
    const out: Record<string, Element> = {};
    for (let i = 0; i < kids.length; i += 2) out[kids[i].textContent!] = kids[i + 1];
    return out;
  };

  test('label, schedule and placeholders', () => {
    const d = dict();
    expect(d.Label.textContent).toBe('local.bills.weekly-backup');
    const cal = d.StartCalendarInterval;
    const c: Record<string, string> = {};
    const k = Array.from(cal.children);
    for (let i = 0; i < k.length; i += 2) c[k[i].textContent!] = k[i + 1].textContent!;
    expect(c).toEqual({ Weekday: '0', Hour: '10', Minute: '0' });
    expect(d.RunAtLoad.tagName).toBe('false');
    expect(d.ProcessType.textContent).toBe('Background');
    const args = Array.from(d.ProgramArguments.children).map((e) => e.textContent);
    expect(args).toEqual(['/bin/bash', '__REPO__/scripts/weekly-backup.sh']);
    expect(d.StandardOutPath.textContent).toBe('__HOME__/Library/Logs/bills-weekly-backup.log');
    expect(d.StandardErrorPath.textContent).toBe('__HOME__/Library/Logs/bills-weekly-backup.log');
    expect(plist).not.toMatch(/\/Users\//);
  });
});

describe('file names', () => {
  test.each(Object.values(paths))('%s is not git-ignored', (p) => {
    const r = spawnSync('git', ['check-ignore', '-q', p], { cwd: root });
    expect(r.status).toBe(1);
  });
});
