#!/bin/bash
# Weekly encrypted backup (D26, D37). Run by launchd on the owner's Mac.
#
# Dumps the live data with PostgreSQL 17's pg_dump, compresses, encrypts to the
# public age key (the plaintext never touches disk), uploads to the locked B2
# bucket, verifies the upload, and records the run in public.job_runs.
#
# Secrets come only from the macOS login Keychain and travel only in
# environment variables set per command, never in argv. Nothing here prints or
# logs a secret, the database address, the bucket name, or any row data.
# Never turn on shell tracing.
#
# Usage: scripts/weekly-backup.sh [--check]
#   --check  verify tools, Keychain items (presence only), the recipient file
#            and a database connection, then exit without dumping or uploading.

set -euo pipefail
umask 077

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib-db-url.sh
source "$HERE/lib-db-url.sh"

export PATH="/opt/homebrew/opt/postgresql@17/bin:/opt/homebrew/bin:/usr/local/opt/postgresql@17/bin:/usr/local/bin:/usr/bin:/bin"

CHECK_ONLY=0
case "${1:-}" in
  '') ;;
  --check) CHECK_ONLY=1 ;;
  *) echo "usage: weekly-backup.sh [--check]" >&2; exit 2 ;;
esac

KEYCHAIN_USER="${USER:-$(id -un)}"
RECIPIENT_FILE="$HOME/.config/bills/age-recipient.txt"
CA_FILE="$HOME/.config/bills/supabase-ca.crt"

# Connection settings that do not depend on the URL are set first, before any
# trap can run psql. A libpq service file would override the environment, so
# drop it.
unset PGSERVICE PGSERVICEFILE
# verify-full against Supabase's own CA, so the script only talks to the real
# pooler. SCRAM only, so the password is never sent in clear. Channel binding
# is not offered by Supabase's pooler, so it is not required.
export PGSSLMODE=verify-full
export PGSSLROOTCERT="$CA_FILE"
export PGREQUIREAUTH=scram-sha-256
# A dead network must not hang the connection attempt forever.
export PGCONNECT_TIMEOUT=30

STEP=check
TMPDIR_RUN=""
DB_URL=""
DB_HOST=""
DB_PASSWORD="" B2_KEY_ID="" B2_KEY="" BUCKET=""
RECORD_FAILURE=0
MISSING=0

ok() { if [ "$CHECK_ONLY" -eq 1 ]; then echo "OK: $1"; fi; }

# Signals become non-zero exits so the EXIT trap records the failure.
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

# Best-effort failure record: fixed step word only, no data. Then a fixed
# notification, and cleanup of the temp directory.
on_exit() {
  local rc=$?
  trap - EXIT
  if [ -n "$TMPDIR_RUN" ] && [ -d "$TMPDIR_RUN" ]; then
    rm -rf "$TMPDIR_RUN"
  fi
  if [ "$rc" -ne 0 ] && [ "$RECORD_FAILURE" -eq 1 ]; then
    log "failed step=$STEP"
    if [ -n "$DB_HOST" ]; then
      PGPASSWORD="$DB_PASSWORD" psql -v ON_ERROR_STOP=1 -q -At \
        -c "select public.record_job_run('backup', false, 'failed=$STEP')" \
        >/dev/null 2>&1 || true
    fi
    osascript -e 'display notification "Bills backup failed: see the log" with title "Bills backup"' \
      >/dev/null 2>&1 || true
  fi
  exit "$rc"
}
trap on_exit EXIT

fail() {
  log "$1"
  exit 1
}

# Reads one Keychain item into the named variable. Prints only the item name
# when it is missing, never a value.
load_item() {
  local var="$1" service="$2" value
  if value=$(security find-generic-password -a "$KEYCHAIN_USER" -s "$service" -w 2>/dev/null) && [ -n "$value" ]; then
    printf -v "$var" '%s' "$value"
    ok "Keychain item $service"
    return 0
  fi
  echo "MISSING: Keychain item $service"
  MISSING=1
  return 0
}

major_of() { sed -n 's/[^0-9]*\([0-9][0-9]*\)\..*/\1/p' | head -n 1; }

check_tools() {
  local v
  for t in pg_dump psql; do
    if ! command -v "$t" >/dev/null 2>&1; then
      echo "MISSING: $t (brew install postgresql@17)"; MISSING=1; continue
    fi
    v=$("$t" --version 2>/dev/null | major_of || true)
    if [ "$v" != "17" ]; then
      echo "MISSING: $t major version 17"; MISSING=1
    else
      ok "$t 17"
    fi
  done

  if command -v age >/dev/null 2>&1; then
    local av amaj amin
    av=$(age --version 2>/dev/null | head -n 1 | sed 's/^[^0-9]*//')
    amaj=${av%%.*}; amin=${av#*.}; amin=${amin%%.*}
    if [[ "$amaj" =~ ^[0-9]+$ && "$amin" =~ ^[0-9]+$ ]] && { [ "$amaj" -gt 1 ] || { [ "$amaj" -eq 1 ] && [ "$amin" -ge 3 ]; }; }; then
      ok "age 1.3 or newer"
    else
      echo "MISSING: age 1.3 or newer (brew upgrade age)"; MISSING=1
    fi
  else
    echo "MISSING: age (brew install age)"; MISSING=1
  fi

  if command -v b2 >/dev/null 2>&1; then
    ok "b2"
  else
    echo "MISSING: b2 (brew install b2-tools)"; MISSING=1
  fi

  if [ -s "$RECIPIENT_FILE" ]; then
    ok "age recipient file"
  else
    echo "MISSING: age recipient file (~/.config/bills/age-recipient.txt)"; MISSING=1
  fi

  if [ -s "$CA_FILE" ]; then
    ok "Supabase CA certificate"
  else
    echo "MISSING: Supabase CA certificate (~/.config/bills/supabase-ca.crt)"; MISSING=1
  fi
}

# ---- Step: check ----
if [ "$CHECK_ONLY" -eq 0 ]; then RECORD_FAILURE=1; fi
log "step=check"

check_tools
load_item DB_URL bills-backup-db-url
load_item DB_PASSWORD bills-backup-db-password
load_item B2_KEY_ID bills-backup-b2-key-id
load_item B2_KEY bills-backup-b2-app-key
load_item BUCKET bills-backup-b2-bucket
[ "$MISSING" -eq 0 ] || fail "check failed: setup incomplete"

# The URL must not carry the password (Supabase's Connect box shows a
# placeholder for it). Connection details travel in libpq environment
# variables, so neither the URL nor the password is ever in argv.
rc=0
parse_db_url "$DB_URL" || rc=$?
DB_URL=""
if [ "$rc" -eq 2 ]; then
  fail "check failed: the database URL must not contain the password; store it without one"
elif [ "$rc" -ne 0 ]; then
  fail "check failed: the database URL must look like postgresql://user@host:port/database"
fi
export PGHOST="$DB_HOST" PGPORT="$DB_PORT" PGUSER="$DB_USER" PGDATABASE="$DB_NAME"
# The password and the b2 key are set per command below, so no other process
# inherits them.

if ! PGPASSWORD="$DB_PASSWORD" psql -v ON_ERROR_STOP=1 -q -At -c 'select 1' >/dev/null 2>&1; then
  if [ "$CHECK_ONLY" -eq 1 ]; then echo "MISSING: database connection"; fi
  fail "check failed: database connection"
fi

if [ "$CHECK_ONLY" -eq 1 ]; then
  echo "OK: database connection"
  echo "OK: ready for a backup"
  RECORD_FAILURE=0
  exit 0
fi

# ---- Step: dump ----
STEP=dump
TMPDIR_RUN=$(mktemp -d)
# b2 caches its login (key and token) in an account-info database. Keep it in
# the temp directory so the EXIT trap deletes it and nothing persists.
export B2_ACCOUNT_INFO="$TMPDIR_RUN/b2-account-info"
NAME="bills-$(date -u +%Y-%m-%dT%H%MZ).sql.gz.age"
FILE="$TMPDIR_RUN/$NAME"
log "step=dump"

DUMP_ARGS=(
  --data-only
  --schema=public
  --schema=auth
  --exclude-table=auth.schema_migrations
  --exclude-table-data=auth.sessions
  --exclude-table-data=auth.refresh_tokens
  --exclude-table-data=auth.one_time_tokens
  --exclude-table-data=auth.flow_state
  --exclude-table-data=auth.audit_log_entries
  --exclude-table-data=auth.mfa_amr_claims
  --exclude-table-data=auth.mfa_challenges
  --no-owner
  --no-privileges
)

# pipefail makes a pg_dump failure fail the whole pipeline.
if ! PGPASSWORD="$DB_PASSWORD" pg_dump "${DUMP_ARGS[@]}" 2>/dev/null | gzip -9 | age -R "$RECIPIENT_FILE" >"$FILE" 2>/dev/null; then
  fail "dump failed"
fi

SIZE=$(wc -c <"$FILE" | tr -d ' ')
if [ "$SIZE" -lt 1024 ]; then
  fail "dump too small: refusing to upload (bytes=$SIZE)"
fi
log "dumped bytes=$SIZE"

# ---- Step: upload ----
STEP=upload
log "step=upload"
if ! B2_APPLICATION_KEY_ID="$B2_KEY_ID" B2_APPLICATION_KEY="$B2_KEY" \
  b2 file upload "$BUCKET" "$FILE" "$NAME" >/dev/null 2>&1; then
  fail "upload failed"
fi

# ---- Step: verify ----
STEP=verify
log "step=verify"
if ! LISTING=$(B2_APPLICATION_KEY_ID="$B2_KEY_ID" B2_APPLICATION_KEY="$B2_KEY" \
  b2 ls --long "b2://$BUCKET/" 2>/dev/null); then
  fail "verify failed: could not list the bucket"
fi
if ! printf '%s\n' "$LISTING" | awk -v n="$NAME" -v s="$SIZE" '
  # b2 ls --long columns: id, action, date, time, size, name
  $2 == "upload" && $5 == s && $NF == n { found = 1 }
  END { exit !found }'; then
  fail "verify failed: uploaded file not found with the local size"
fi
log "verified bytes=$SIZE"

# ---- Step: record ----
STEP=record
log "step=record"
if ! PGPASSWORD="$DB_PASSWORD" psql -v ON_ERROR_STOP=1 -q -At \
  -c "select public.record_job_run('backup', true, 'bytes=$SIZE')" >/dev/null 2>&1; then
  fail "record failed"
fi

RECORD_FAILURE=0
log "done bytes=$SIZE"
