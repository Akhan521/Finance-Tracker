#!/bin/bash
# Strict parser for the database URL kept in the Keychain (sourced by
# weekly-backup.sh; also unit-tested). Pure: prints nothing, touches nothing.
#
# parse_db_url <url>
#   0  ok: sets DB_HOST, DB_PORT, DB_USER, DB_NAME
#   2  the URL carries a password (a ":" before the "@", or the placeholder)
#   3  anything else that is not postgresql://user@host:port/database

parse_db_url() {
  local url="$1" authority
  DB_HOST="" DB_PORT="" DB_USER="" DB_NAME=""

  case "$url" in
    *'[YOUR-PASSWORD]'*) return 2 ;;
  esac

  if [[ "$url" =~ ^postgres(ql)?://([^/]*)/ ]]; then
    authority="${BASH_REMATCH[2]}"
    case "$authority" in
      *@*:*@*) return 3 ;;
      *:*@*) return 2 ;;
    esac
  fi

  if [[ "$url" =~ ^postgres(ql)?://([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):([0-9]+)/([A-Za-z0-9_-]+)$ ]]; then
    DB_USER="${BASH_REMATCH[2]}"
    DB_HOST="${BASH_REMATCH[3]}"
    DB_PORT="${BASH_REMATCH[4]}"
    DB_NAME="${BASH_REMATCH[5]}"
    return 0
  fi
  return 3
}
