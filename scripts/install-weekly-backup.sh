#!/bin/bash
# Installs (or removes) the weekly backup launchd job for the current user.
# Fills the plist template with this repo's location and $HOME, lints it, and
# loads it into the user's launchd domain. Needs no elevated rights. Prints no secrets.
#
# Usage: scripts/install-weekly-backup.sh [--uninstall]

set -euo pipefail

LABEL="local.bills.weekly-backup"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEMPLATE="$REPO/ops/launchd/weekly-backup.plist.template"
AGENTS="$HOME/Library/LaunchAgents"
PLIST="$AGENTS/$LABEL.plist"
DOMAIN="gui/$(id -u)"

case "${1:-}" in
  --uninstall)
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    echo "Unloaded $LABEL and removed its plist."
    exit 0
    ;;
  '') ;;
  *) echo "usage: install-weekly-backup.sh [--uninstall]" >&2; exit 2 ;;
esac

mkdir -p "$AGENTS" "$HOME/Library/Logs"

# Escape characters that are special in a sed replacement.
esc() { printf '%s' "$1" | sed -e 's/[\/&|]/\\&/g'; }
sed -e "s|__REPO__|$(esc "$REPO")|g" -e "s|__HOME__|$(esc "$HOME")|g" "$TEMPLATE" >"$PLIST"
chmod 644 "$PLIST"
plutil -lint "$PLIST" >/dev/null
echo "Wrote $PLIST (mode 644, lint OK)."

LOG="$HOME/Library/Logs/bills-weekly-backup.log"
touch "$LOG"
chmod 600 "$LOG"

launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
launchctl bootstrap "$DOMAIN" "$PLIST"
echo "Loaded $LABEL: runs Sundays at 10:00 local time (or at the next wake)."
echo "Log: $HOME/Library/Logs/bills-weekly-backup.log"
