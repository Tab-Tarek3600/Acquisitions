#!/usr/bin/env bash
# =============================================================================
# scripts/arcjet-verify.sh — "is my Arcjet protection actually working?"
# =============================================================================
# One command, three verdicts, all read over HTTP (no app code touched):
#
#   MODE  is a decision coming back from Arcjet at all, and is it LIVE?
#   RATE  does the sliding-window bucket actually deny you when you hammer?
#   BOT   does detectBot really 403 a catalogue bot that is not allow-listed?
#
#   bash scripts/arcjet-verify.sh                    # against localhost:3000
#   bash scripts/arcjet-verify.sh --only mode,bot    # subset
#   bash scripts/arcjet-verify.sh --max 12           # requests in the rate loop
#   bash scripts/arcjet-verify.sh --recover          # also wait out the window
#   bash scripts/arcjet-verify.sh --base-url https://api.example.com
#
# Exit status: 0 = protection proven, 1 = something is NOT protecting you,
#              2 = setup problem (HTTPie missing / app unreachable).
#
# Why the order MODE → RATE → BOT: a denial (429 or 403) is cached by Arcjet for
# the client fingerprint, and inside Docker every client shares the NAT'ed
# container IP. So the rate test poisons the IP for the bot test. When that
# happens the bot check reports INCONCLUSIVE (not FAIL) and tells you the one
# command that clears it: `docker compose restart app`.
# =============================================================================
set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

BASE_URL="${ARCJET_VERIFY_URL:-http://localhost:${APP_HOST_PORT:-3000}}"
TARGET="${VERIFY_TARGET:-/api}"          # /health is exempt: it never consumes a bucket
MAX="${MAX:-12}"                         # > default guest limit (5/min) so it must trip
ONLY="mode rate bot"
RECOVER=0
COMPOSE="docker compose$( [ -n "${COMPOSE_FILE:-}" ] && printf " -f %s" "$COMPOSE_FILE" )"
UA="${VERIFY_UA:-Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36}"
BOT_UA="Scrapy/2.11.0 (+https://scrapy.org)"

c_g=$'\033[32m'; c_r=$'\033[31m'; c_y=$'\033[33m'; c_d=$'\033[2m'; c_h=$'\033[36m'; c_0=$'\033[0m'
pass_n=0; fail_n=0; inc_n=0; ran_n=0

section() { echo; echo "${c_h}$*${c_0}"; }
ok() { pass_n=$((pass_n + 1)); ran_n=$((ran_n + 1)); printf "  ${c_g}PASS${c_0} %s\n" "$1"; }
bad() {
  fail_n=$((fail_n + 1)); ran_n=$((ran_n + 1))
  printf "  ${c_r}FAIL${c_0} %s\n" "$1"
  [ -n "${2:-}" ] && printf "       ${c_d}%s${c_0}\n" "$2"
}
inc() {
  inc_n=$((inc_n + 1)); ran_n=$((ran_n + 1))
  printf "  ${c_y}INCONCLUSIVE${c_0} %s\n" "$1"
  [ -n "${2:-}" ] && printf "       ${c_d}%s${c_0}\n" "$2"
}
info() { [ -n "${1:-}" ] && printf "       ${c_d}… %s${c_0}\n" "$1"; }
want() { [[ " $ONLY " == *" $1 "* ]]; }

while [ $# -gt 0 ]; do
  case "$1" in
    --base-url) BASE_URL="${2:?--base-url needs a value}"; shift 2 ;;
    --target) TARGET="${2:?}"; shift 2 ;;
    --max) MAX="${2:?--max needs a number}"; shift 2 ;;
    --only) ONLY="${2:?--only needs one of: mode rate bot recover}"; ONLY="${ONLY//,/ }"; shift 2 ;;
    --recover) ONLY="$ONLY recover"; shift ;;
    --ua) UA="${2:?}"; shift 2 ;;
    -h | --help) sed -n '2,29p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
done
BASE_URL="${BASE_URL%/}"
[[ "$MAX" =~ ^[0-9]+$ ]] && [ "$MAX" -ge 2 ] || { echo "--max must be >= 2" >&2; exit 2; }

command -v http >/dev/null 2>&1 || {
  echo "${c_r}✖ HTTPie is not installed.${c_0} brew install httpie | pipx install httpie | sudo apt install httpie" >&2
  exit 2
}

STATUS=""; HEADERS=""; BODY=""
# req [User-Agent] METHOD URL — sets $STATUS/$HEADERS/$BODY
req() {
  local ua="$1"; shift
  local clean
  OUT="$(http --ignore-stdin --print=hb --timeout=15 \
    "$@" "User-Agent:$ua" 2>&1)"
  clean="$(printf '%s\n' "$OUT" | tr -d '\r')"
  STATUS="$(printf '%s\n' "$clean" | sed -n 's#^HTTP/[0-9.]* \([0-9][0-9][0-9]\).*#\1#p' | tail -n1)"
  HEADERS="$(printf '%s\n' "$clean" | awk '/^HTTP\// {f=1; next} f && $0=="" {exit} f {print}')"
  BODY="$(printf '%s\n' "$clean" | awk '/^HTTP\// {f=1; next} !f {next} { if (!sep) { if ($0=="") sep=1; next } print }')"
  return 0
}
hget() { printf '%s\n' "$HEADERS" | grep -i "^$1:" | head -n1 | sed -E "s/^[^:]+:[[:space:]]*//" | tr -d '\r'; }
peek() { printf '%s' "$BODY" | sed '/^[[:space:]]*$/d' | tr '\n' ' ' | head -c 160; }

echo "${c_h}Arcjet protection check${c_0}  ${c_d}$BASE_URL$TARGET${c_0}"
echo "${c_d}client UA for the pass/hammer probes: browser-like (HTTPie's own UA is denied by the strict default)${c_0}"
[ "$MAX" -lt 6 ] && info "--max $MAX is below the default guest limit (5/min): the rate check needs at least 6 requests"

# --------------------------------------------------------------- 1. MODE ----
if want mode; then
  section "1. Is Arcjet actually deciding (and in LIVE mode)?"
  req "$UA" GET "$BASE_URL$TARGET"
  if [ -z "$STATUS" ]; then
    bad "app answers $BASE_URL$TARGET" "no HTTP response — start it: $COMPOSE up -d (is the port mapped? APP_HOST_PORT)"
    echo; echo "${c_r}✖ nothing to test.${c_0} Fix connectivity first."; exit 2
  fi
  ajmode="$(hget x-arcjet-mode)"
  ajrule="$(hget x-arcjet-rule)"
  case "$STATUS/$ajmode" in
    */LIVE)
      ok "Arcjet returned a decision and mode is LIVE (X-Arcjet-Rule: ${ajrule:-?})"
      ;;
    */DRY_RUN)
      bad "mode=DRY_RUN: denials are logged, never enforced" "set ARCJET_MODE=LIVE in .env.<mode> and restart the app container"
      ;;
    */)
      if [ "$STATUS" = 503 ]; then
        bad "503 from the security layer" "Arcjet could not decide and ARCJET_FAIL_CLOSED=true — check ARCJET_KEY and outbound access to api.arcjet.com"
      else
        bad "no X-Arcjet-Mode header: the request was NOT checked" \
          "empty ARCJET_KEY (client off), or Arcjet errored (invalid key / no network) and fail-open let it through. See: $COMPOSE logs app | grep -i arcjet"
      fi
      ;;
  esac
  info "expected on a healthy stack: HTTP 200 + x-arcjet-mode: LIVE + x-arcjet-rule: ALLOW"
fi

# --------------------------------------------------------------- 2. RATE ----
if want rate; then
  section "2. Does the rate limit deny you when you hammer? (allowed client, $MAX requests)"
  hit=""; n=0; rate_limit=""; retry_after=""
  for _ in $(seq 1 "$MAX"); do
    n=$((n + 1))
    req "$UA" GET "$BASE_URL$TARGET"
    case "$STATUS" in
      429) hit="429"; rate_limit="$(hget ratelimit-limit)"; retry_after="$(hget retry-after)"; break ;;
      403) hit="403"; break ;;
      "") hit="none"; break ;;
    esac
  done
  case "$hit" in
    429)
      ok "denied at request $n with HTTP 429 → slidingWindow is enforcing"
      info "RateLimit-Limit: ${rate_limit:-?}  Retry-After: ${retry_after:-?}s  (X-Arcjet-Rule: $(hget x-arcjet-rule))"
      [ -n "$rate_limit" ] && info "the live bucket for this client is $rate_limit requests/minute"
      ;;
    403)
      inc "got 403 instead of 429 at request $n" "that is a cached bot/shield denial, not the rate rule → $COMPOSE restart app && bash scripts/arcjet-verify.sh --only rate"
      ;;
    none)
      bad "no HTTP response during the loop" "the app died or restarted mid-test"
      ;;
    *)
      bad "all $MAX requests returned 200 — the rate limit never fired" \
        "check the boot banner: $COMPOSE logs app | grep '\[arcjet\]' — a relaxed ARCJET_*_LIMIT prints a WARNING there"
      info "if the banner says relaxed, unset it: docker compose up -d --force-recreate app (env comes from .env.<mode>)"
      info "if the banner shows limits=guest:5/min and you still see $MAX × 200, Arcjet is not evaluating the rule → look for 'Arcjet errored' in the logs"
      ;;
  esac
fi

# ---------------------------------------------------------------- 3. BOT ----
if want bot; then
  section "3. Does detectBot deny automated clients? (default policy = your b7c42a8 list: search engines + preview only)"
  req "$BOT_UA" GET "$BASE_URL$TARGET"
  case "${STATUS:-}" in
    403)
      ok "catalogue bot ($BOT_UA) denied with 403 → detectBot is really blocking"
      info "$(peek)"
      ;;
    429)
      inc "bot probe got 429, not 403" "the rate test above cached a denial for this IP, which masks the bot rule → $COMPOSE restart app && bash scripts/arcjet-verify.sh --only bot"
      ;;
    200)
      bad "bot probe was ALLOWED" "Arcjet is not enforcing (check ARCJET_KEY / ARCJET_MODE) — a Scrapy UA is never in the default allow-list"
      info "$(peek)"
      ;;
    *)
      bad "bot probe got HTTP ${STATUS:-none}" "unreachable mid-test"
      ;;
  esac

  # Tool UAs: reported, not asserted — whether they pass depends on ARCJET_ALLOW_BOTS,
  # which is empty by default (so they should be 403, exactly like v1).
  for tool in HTTPie/3.2.4 curl/8.5.0 python-requests/2.32.3; do
    req "$tool" GET "$BASE_URL$TARGET"
    case "${STATUS:-}" in
      403) info "$tool → 403 (denied: the strict default, same as b7c42a8)" ;;
      429) info "$tool → 429 (denied by the bucket / cached denial)" ;;
      200) info "$tool → 200 because it is listed in ARCJET_ALLOW_BOTS — that is a deliberate relaxation" ;;
    esac
  done
fi

# ------------------------------------------------------------- 4. RECOVER ---
if want recover; then
  section "4. Does the bucket refill after the window?"
  wait_s="$(hget retry-after)"
  case "${wait_s:-}" in
    ''|*[!0-9]*)
      inc "no Retry-After to wait on" "run the rate check first (it is the one that trips the bucket): --only rate,recover"
      wait_s=""
      ;;
  esac
  [ -n "$wait_s" ] && [ "$wait_s" -gt 65 ] && wait_s=65
  if [ -n "$wait_s" ]; then
  echo "  ${c_d}waiting ${wait_s}s (Retry-After) …${c_0}"
  sleep "$wait_s"
  req "$UA" GET "$BASE_URL$TARGET"
  if [ "${STATUS:-}" = 200 ]; then
    ok "200 again after ${wait_s}s → the block was a TTL window, not a permanent ban"
  else
    inc "still HTTP $STATUS after ${wait_s}s" "the cached per-IP denial outlives the Retry-After hint; $COMPOSE restart app clears it"
  fi
  fi
fi

# ---------------------------------------------------------------- summary ---
if [ "$ran_n" = 0 ]; then
  echo "${c_r}✖ no check ran${c_0} — --only selected nothing valid (accepted: mode, rate, bot, recover)" >&2
  exit 2
fi
echo
echo "──────────────────────────────────────────────────────────"
printf " ${c_g}%d pass${c_0}  ${c_r}%d fail${c_0}  ${c_y}%d inconclusive${c_0}\n" "$pass_n" "$fail_n" "$inc_n"
echo "──────────────────────────────────────────────────────────"
if [ "$fail_n" -gt 0 ]; then
  echo "${c_r}✖ your protection is not doing what you think it does.${c_0}"
  echo "  ${c_d}config as the app sees it: $COMPOSE logs app | grep '\[arcjet\]'${c_0}"
  echo "  ${c_d}every denial, with the rule that fired: $COMPOSE logs app | grep -i 'Arcjet denied\\|Arcjet errored'${c_0}"
  exit 1
fi
if [ "$inc_n" -gt 0 ]; then
  echo "${c_y}▲ parts inconclusive because a cached denial masks the next probe.${c_0}"
  echo "  ${c_d}$COMPOSE restart app && bash scripts/arcjet-verify.sh --only bot${c_0}"
  exit 1
fi
echo "${c_g}✔ Arcjet is live: decisions arrive, the bucket denies, unknown bots get 403.${c_0}"
echo "${c_d}note: this run left a cached denial on your container IP — restart the app to clear it.${c_0}"
