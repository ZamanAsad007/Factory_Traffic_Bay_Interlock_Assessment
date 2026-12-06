#!/usr/bin/env bash
# scripts/guard-secrets.sh [--staged|--all]
# Prints FILE NAMES only, never matched content, so secrets never reach logs.
set -uo pipefail
mode="${1:---staged}"
if [ "$mode" = "--all" ]; then files=$(git ls-files); else files=$(git diff --cached --name-only --diff-filter=ACMR); fi
[ -z "$files" ] && exit 0

BLOCKED_NAME='(^|/)(\.env(\..+)?|[^/]*\.(pem|key|p12|pfx|db|sqlite|sqlite3|db-wal|db-shm)|id_rsa[^/]*|credentials[^/]*\.json|[^/]*service-account[^/]*\.json|DESIGN\.md|Factory_Traffic_Bay_Interlock_Assessment\.docx\.md)$'
ALLOWED_NAME='(^|/)\.env\.example$'
SKIP_CONTENT='^(\.env\.example|scripts/guard-secrets\.sh|\.githooks/pre-commit|\.githooks/pre-push)$'
PATTERN='AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|(api[_-]?key|secret|token|passw(or)?d|vapid[_-]?[a-z]*[_-]?key)[^[:alnum:]]{0,4}[:=][^[:alnum:]]{0,3}[A-Za-z0-9_/+=-]{16,}'

fail=0
while IFS= read -r f; do
  [ -z "$f" ] && continue
  if [[ "$f" =~ $BLOCKED_NAME ]] && ! [[ "$f" =~ $ALLOWED_NAME ]]; then
    echo "BLOCKED file: $f"; fail=1; continue
  fi
  [[ "$f" =~ $SKIP_CONTENT ]] && continue
  if [ "$mode" = "--all" ]; then src=$(cat -- "$f" 2>/dev/null); else src=$(git show ":$f" 2>/dev/null); fi
  if printf '%s' "$src" | grep -Eiq -- "$PATTERN"; then
    echo "POSSIBLE SECRET in: $f"; fail=1
  fi
done <<< "$files"

if [ "$fail" -eq 1 ]; then
  echo "Commit blocked. Remove the secret/file, rotate it if it was ever real, then retry."
  exit 1
fi
exit 0
