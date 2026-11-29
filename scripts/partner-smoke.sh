#!/usr/bin/env bash
# Smoke-test a deployed /partner page. Never prints page content or the codeword.
#
#   bash scripts/partner-smoke.sh https://partner-page-anton-miami.avguchenko.workers.dev
#
# Checks the form-only, wrong-codeword and forged-cookie cases. Then asks for the codeword
# (hidden input; or set PARTNER_CODEWORD in the environment, or press Enter to skip) to check
# the success case. Uses 1 wrong attempt of the 5 allowed per IP per 15 minutes.
set -euo pipefail

BASE="${1:?usage: partner-smoke.sh <base-url>}"
URL="$BASE/partner"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
pass=0; fail=0
check() { if eval "$2"; then echo "  PASS  $1"; pass=$((pass+1)); else echo "  FAIL  $1"; fail=$((fail+1)); fi; }
hdr() { grep -i "^$1:" "$tmp/h" | head -1 | cut -d' ' -f2- | tr -d '\r'; }

echo "1. No cookie"
code=$(curl -s -D "$tmp/h" -o "$tmp/b" -w '%{http_code}' "$URL")
check "GET /partner -> 200 (got $code)" '[ "$code" = 200 ]'
check "shows the codeword form" 'grep -q "name=\"codeword\"" "$tmp/b"'
check "does not show the plan" '! grep -q "<article>" "$tmp/b"'
check "X-Robots-Tag noindex" '[[ "$(hdr X-Robots-Tag)" == *noindex* ]]'
check "Cache-Control private, no-store" '[ "$(hdr Cache-Control)" = "private, no-store" ]'

echo "2. Wrong codeword"
code=$(curl -s -D "$tmp/h" -o "$tmp/b" -w '%{http_code}' --data-urlencode "codeword=definitely-wrong-$RANDOM" "$URL")
check "POST wrong -> 401 (got $code)" '[ "$code" = 401 ]'
check "form shown again" 'grep -q "name=\"codeword\"" "$tmp/b"'
check "no plan, no cookie" '! grep -q "<article>" "$tmp/b" && ! grep -qi "^set-cookie: am_partner" "$tmp/h"'

echo "3. Forged cookies"
exp=$(( $(date +%s) + 86400 ))
for c in "yes" "$exp.$(printf 'A%.0s' {1..43})" "$exp.Zm9yZ2VkLXNpZ25hdHVyZS1mb3JnZWQtc2lnbmF0dXJlLWZvcmdl" "9999999999.abc"; do
  code=$(curl -s -o "$tmp/b" -w '%{http_code}' -H "Cookie: am_partner=$c" "$URL")
  check "forged cookie rejected: ${c:0:24}..." '[ "$code" = 200 ] && grep -q "name=\"codeword\"" "$tmp/b" && ! grep -q "<article>" "$tmp/b"'
done

echo "4. robots.txt"
check "Disallow: /partner" 'curl -s "$BASE/robots.txt" | grep -qx "Disallow: /partner"'

echo "5. Right codeword"
cw="${PARTNER_CODEWORD:-}"
if [ -z "$cw" ] && [ -t 0 ]; then read -rsp "  Codeword (hidden, Enter to skip): " cw; echo; fi
if [ -n "$cw" ]; then
  code=$(printf 'codeword=' | cat - <(printf '%s' "$cw" | python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.stdin.read()),end="")') \
    | curl -s -D "$tmp/h" -o "$tmp/b" -w '%{http_code}' --data-binary @- -H 'Content-Type: application/x-www-form-urlencoded' "$URL")
  unset cw
  check "POST right -> 200 (got $code)" '[ "$code" = 200 ]'
  check "plan shown" 'grep -q "<article>" "$tmp/b"'
  sc=$(grep -i '^set-cookie: am_partner=' "$tmp/h" | tr -d '\r' || true)
  for a in HttpOnly Secure SameSite=Lax Path=/partner Max-Age=2592000; do check "cookie has $a" '[[ "$sc" == *"$a"* ]]'; done
  val=$(printf '%s' "$sc" | sed -E 's/^[Ss]et-[Cc]ookie: am_partner=([^;]*).*/\1/')
  code=$(curl -s -o "$tmp/b" -w '%{http_code}' -H "Cookie: am_partner=$val" "$URL")
  check "GET with that cookie shows the plan" '[ "$code" = 200 ] && grep -q "<article>" "$tmp/b"'
  bad="${val%?}$([ "${val: -1}" = A ] && echo B || echo A)"
  code=$(curl -s -o "$tmp/b" -w '%{http_code}' -H "Cookie: am_partner=$bad" "$URL")
  check "same cookie with one character changed is rejected" '! grep -q "<article>" "$tmp/b"'
  check "same signature with a later expiry is rejected" '! curl -s -H "Cookie: am_partner=$(( ${val%%.*} + 999 )).${val#*.}" "$URL" | grep -q "<article>"'
else
  echo "  SKIP  (no codeword given)"
fi

echo; echo "$pass passed, $fail failed"
[ "$fail" = 0 ]
