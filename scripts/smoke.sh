#!/usr/bin/env bash
# =============================================================================
# scripts/smoke.sh — end-to-end smoke test with HTTPie
# =============================================================================
#   bash scripts/smoke.sh                       # test the local dev stack
#   bash scripts/smoke.sh --verbose             # print bodies + created ids
#   bash scripts/smoke.sh --only http           # http | auth | db | security (space separated)
#   bash scripts/smoke.sh --only security       # enforcement checks only: fits the 5/min bucket
#   bash scripts/smoke.sh --no-db               # skip the psql section
#   bash scripts/smoke.sh --security            # verify Arcjet is ON and effective
#                                               # (aliases: --ratelimit --arcjet-live)
#   bash scripts/smoke.sh --base-url https://api.example.com --no-db
#
# Arcjet enforces the production bucket in development too (guest 5/min, 5 per 2s).
# A full suite sends ~30 requests, so run it against a widened container:
#   ARCJET_GUEST_LIMIT=200 ARCJET_BURST_MAX=50 docker compose up -d --force-recreate app
# and use `bash scripts/arcjet-verify.sh` to prove the strict limits actually bite.
#
# Requires HTTPie (`http`). The db section also needs docker + compose.
# Exit status: 0 all checks passed, 1 something failed, 2 setup problem.
# =============================================================================
set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

BASE_URL="${SMOKE_BASE_URL:-http://localhost:${APP_HOST_PORT:-3000}}"
EMAIL="${SMOKE_EMAIL:-tester+$(date +%s)@example.com}"
PASSWORD="${SMOKE_PASSWORD:-Passw0rd!23456}"
NAME="Smoke Tester"
CHECKS="http auth db"
SECURITY=0
VERBOSE=0
DB_URI="${SMOKE_DB_URI:-postgres://neon:npg@localhost:5432/neondb?sslmode=no-verify}"
# Browser-ish User-Agent: Arcjet's detectBot (mode LIVE) flags HTTPie/curl as bots.
UA="${SMOKE_UA:-Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36}"
SESSION="$(mktemp -u -t acquisitions-smoke.XXXXXX.json)"   # -u: name only; HTTPie writes it
COMPOSE="docker compose$( [ -n "${COMPOSE_FILE:-}" ] && printf " -f %s" "$COMPOSE_FILE" )"
trap 'rm -f "$SESSION"' EXIT

c_g=$'\033[32m'; c_r=$'\033[31m'; c_y=$'\033[33m'; c_d=$'\033[2m'; c_h=$'\033[36m'; c_0=$'\033[0m'
pass_n=0; fail_n=0; skip_n=0

section() { echo; echo "${c_h}$*${c_0}"; }
ok() { pass_n=$((pass_n + 1)); printf "  ${c_g}PASS${c_0} %s\n" "$1"; }
bad() {
  fail_n=$((fail_n + 1))
  printf "  ${c_r}FAIL${c_0} %s\n" "$1"
  [ -n "${2:-}" ] && printf "       ${c_d}%s${c_0}\n" "$2"
}
skip() { skip_n=$((skip_n + 1)); printf "  ${c_y}SKIP${c_0} %s\n" "$1"; }
info() { [ -n "${1:-}" ] && printf "  ${c_d}...  %s${c_0}\n" "$1"; }
want() { [[ " $CHECKS " == *" $1 "* ]]; }

while [ $# -gt 0 ]; do
  case "$1" in
    --base-url) BASE_URL="${2:?--base-url needs a value}"; shift 2 ;;
    --email) EMAIL="${2:?}"; shift 2 ;;
    --password) PASSWORD="${2:?}"; shift 2 ;;
    --only) CHECKS="${2:?--only needs one of: http auth db security}"; shift 2 ;;
    # handled after parsing: --only security means "enforcement checks only"
    --no-db) CHECKS="${CHECKS// db/}"; shift ;;
    --security | --ratelimit | --arcjet-live) SECURITY=1; shift ;;
    -v | --verbose) VERBOSE=1; shift ;;
    -h | --help) sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
done
if [[ " $CHECKS " == *" security "* ]]; then SECURITY=1; CHECKS=""; fi
BASE_URL="${BASE_URL%/}"

command -v http >/dev/null 2>&1 || {
  echo "${c_r}✖ HTTPie is not installed.${c_0} Get it with: brew install httpie | pipx install httpie | sudo apt install httpie" >&2
  exit 2
}
command -v jq >/dev/null 2>&1 && HAS_JQ=1 || HAS_JQ=0

STATUS=""; HEADERS=""; BODY=""; OUT=""
# req METHOD URL [request-items…]   →  sets $STATUS, $HEADERS, $BODY
# Options must come before METHOD/URL and request items after it (HTTPie CLI order).
req() {
  local method="$1" url="$2"
  shift 2
  # A caller may pass its own User-Agent (the security section needs several);
  # sending two would make HTTPie join them, so only add the default when absent.
  local ua=("$@") has_ua=0 a
  for a in "$@"; do [[ "$a" == User-Agent:* || "$a" == user-agent:* ]] && has_ua=1; done
  [ "$has_ua" = 0 ] && ua=("User-Agent:$UA" "$@")
  OUT="$(http --ignore-stdin --print=hb --timeout=20 --follow --session="$SESSION" \
    "$method" "$url" "${ua[@]}" 2>&1)"
  local clean
  clean="$(printf '%s\n' "$OUT" | tr -d '\r')"
  STATUS="$(printf '%s\n' "$clean" | sed -n 's#^HTTP/[0-9.]* \([0-9][0-9][0-9]\).*#\1#p' | tail -n1)"
  HEADERS="$(printf '%s\n' "$clean" | awk '/^HTTP\// {f=1; next} f && $0=="" {exit} f {print}')"
  BODY="$(printf '%s\n' "$clean" | awk '/^HTTP\// {f=1; next} !f {next} { if (!sep) { if ($0=="") sep=1; next } print }')"
  [ -z "$STATUS" ] && BODY="$clean"
  return 0
}

peek() { printf '%s' "$BODY" | sed '/^[[:space:]]*$/d' | tr '\n' ' ' | head -c 220; }

expect() {
  local label="$1" wanted="$2"
  if [ -z "$STATUS" ]; then
    bad "$label" "no HTTP response from $BASE_URL — is the stack running? ($(peek | head -c 160))"
  elif [ "$STATUS" = "$wanted" ]; then
    ok "$label [$STATUS]"
    [ "$VERBOSE" = 1 ] && info "$(peek)"
  else
    local hint="expected HTTP $wanted, got $STATUS — $(peek)"
    case "$STATUS" in
      429)
        hint="Arcjet rate limit stopped the run ($STATUS). The bucket is the production default"
        hint="$hint (guest 5/min, burst 5/2s) and this suite sends ~30 requests."
        hint="$hint For a functional pass: ARCJET_GUEST_LIMIT=200 ARCJET_BURST_MAX=50"
        hint="$hint docker compose up -d --force-recreate app"
        hint="$hint — for the enforcement proof: npm run arcjet:verify"
        ;;
      403)
        hint="Arcjet blocked this client ($STATUS): the UA is not in ARCJET_ALLOW_BOTS"
        hint="$hint (npm run arcjet:bots -- <name>) or an earlier denial is cached for this IP."
        hint="$hint docker compose logs app | grep -i 'Arcjet denied'"
        ;;
    esac
    bad "$label" "$hint"
  fi
}

# jq makes body assertions precise but is optional: fall back to a regex scan.
jget() {
  local key="$1" last
  last="${key##*.}"
  if [ "$HAS_JQ" = 1 ]; then
    printf '%s' "$BODY" | jq -r ".$key // empty" 2>/dev/null
    return
  fi
  # crude, good enough for "status": "OK" / "id": 12
  printf '%s' "$BODY" \
    | grep -o "\"$last\"[[:space:]]*:[[:space:]]*\"\{0,1\}[^,\"}]*" \
    | head -n1 \
    | sed -E 's/.*:[[:space:]]*"?//; s/[[:space:]]+$//'
}

json_is() { [ -n "$BODY" ] && [ "$(jget "$1")" = "$2" ]; }
json_has() { printf '%s' "$BODY" | grep -q "$1"; }

db_query() { $COMPOSE exec -T neon-local psql "$DB_URI" -Atc "$1" 2>/dev/null; }

echo "${c_h}Acquisitions smoke test${c_0} → ${c_h}$BASE_URL${c_0}  ${c_d}(as $EMAIL)${c_0}"

# Probe first so a wrong --base-url fails fast with a clear message.
req GET "$BASE_URL/health"
if [ -z "$STATUS" ]; then
  echo "${c_r}✖ $BASE_URL/health did not answer.${c_0} Start the stack: docker compose up -d --build"
  echo "${c_d}$BASE_URL  (override with --base-url)${c_0}"
  exit 1
fi

# ---------------------------------------------------------------- http ------
if want http; then
  section "HTTP / liveness"
  expect "GET /health responds" 200
  if json_is status OK; then ok "GET /health body → status: OK"
  else bad "GET /health body → status: OK" "$(peek)"; fi
  req GET "$BASE_URL/"; expect "GET / responds 200 (no DB needed)" 200
  req GET "$BASE_URL/api"; expect "GET /api responds 200" 200
  req GET "$BASE_URL/definitely-not-a-route"; expect "unknown route → 404" 404
  printf '%s' "$HEADERS" | grep -qi '^strict-transport-security:' && ok "helmet security headers present" || bad "helmet security headers present" "no HSTS header in the response"
  [ "$VERBOSE" = 1 ] && info "$(printf '%s' "$HEADERS" | grep -iE '^(x-|content-security|access-control)' | head -3 | tr '\n' ' ')"
fi

# ---------------------------------------------------------------- auth ------
if want auth; then
  section "Auth flow  (proves the app can write to the Neon Local branch)"

  req POST "$BASE_URL/api/auth/sign-up" name="$NAME" email="$EMAIL" password="$PASSWORD" role=user
  expect "POST /api/auth/sign-up → 201" 201
  NEW_ID="$(jget user.id)"; [ -n "$NEW_ID" ] && info "created user id=$NEW_ID"
  json_has '"user"' && ok "sign-up returns the created user object" || info "no user object in the response"

  req POST "$BASE_URL/api/auth/sign-up" name="$NAME" email="$EMAIL" password="$PASSWORD" role=user
  expect "POST /api/auth/sign-up duplicate email → 409" 409

  req POST "$BASE_URL/api/auth/sign-up" name="A" email="not-an-email" password="123"
  expect "POST /api/auth/sign-up invalid payload → 400" 400
  json_has '"details"' && ok "400 body carries validation details" || bad "400 body carries validation details" "$(peek)"

  req POST "$BASE_URL/api/auth/sign-in" email="$EMAIL" password="wrong-password-9999"
  expect "POST /api/auth/sign-in wrong password → 401" 401

  req POST "$BASE_URL/api/auth/sign-in" email="never-created-${RANDOM}@example.com" password="$PASSWORD"
  expect "POST /api/auth/sign-in unknown user → 401" 401

  req POST "$BASE_URL/api/auth/sign-in" email="$EMAIL" password="$PASSWORD"
  expect "POST /api/auth/sign-in valid credentials → 200" 200
  printf '%s' "$HEADERS" | grep -qiE '^set-cookie:[[:space:]]*token=[a-zA-Z0-9._-]+' &&
    ok "sign-in sets the httpOnly token cookie" ||
    bad "sign-in sets the httpOnly token cookie" "no usable Set-Cookie: token=… header"

  req POST "$BASE_URL/api/auth/sign-out"
  expect "POST /api/auth/sign-out → 200" 200
  printf '%s' "$HEADERS" | grep -qiE '^set-cookie:[[:space:]]*token=;' &&
    ok "sign-out clears the token cookie" ||
    info "clearing header not detected (Express emits 'token=; Expires=Thu, 01 Jan 1970…')"
fi

# ----------------------------------------------------------------- db -------
if want db; then
  section "Database state (psql through the Neon Local proxy)"
  if ! command -v docker >/dev/null 2>&1; then
    skip "docker CLI not found on this host — use --no-db (e.g. testing a remote URL)"
  elif ! $COMPOSE ps --format '{{.Name}}' 2>/dev/null | grep -q .; then
    skip "no compose project running here (this section needs the local stack)"
  else
    cnt="$(db_query "select count(*) from users")"
    if [ -z "$cnt" ]; then
      bad "users table reachable" "psql failed — check AUTO_MIGRATE (docker compose logs app)"
    elif [ "$cnt" -ge 1 ] 2>/dev/null; then
      ok "public.users exists with $cnt row(s)"
    else
      bad "public.users exists with ≥1 row" "count = 0 — the auth section must have failed"
    fi

    hash="$(db_query "select password from users where email='$EMAIL'")"
    case "$hash" in
      \$2*) ok "password is a bcrypt hash (${hash:0:7}…) — never stored in clear text" ;;
      "") info "no row for $EMAIL to inspect" ;;
      *) bad "password is a bcrypt hash" "stored value: ${hash:0:24}" ;;
    esac

    mig="$(db_query "select count(*) from drizzle.__drizzle_migrations")"
    if [ -n "$mig" ] && [ "$mig" -ge 1 ] 2>/dev/null; then
      ok "drizzle.__drizzle_migrations has $mig row(s) → AUTO_MIGRATE ran over http://neon-local:5432/sql"
    else
      bad "drizzle.__drizzle_migrations has ≥1 row" "got: '${mig:-query failed}'"
    fi

    uniq_idx="$(db_query "select indexname from pg_indexes where tablename='users' and indexdef ilike '%email%' limit 1")"
    [ -n "$uniq_idx" ] && ok "email uniqueness enforced by index $uniq_idx" || info "no email index detected"
  fi
fi

# ------------------------------------------------------- arcjet enforcement --
if [ "$SECURITY" = 1 ]; then
  section "Arcjet enforces your original policy (b7c42a8 defaults: 5/10/20 per min, 5 per 2s, tools NOT allow-listed)"
  # Order matters: a DENY is cached per client fingerprint (derived from the IP) and
  # Docker NATs every client on your host through one address. So the probes that must
  # PASS run first, the ones meant to be DENIED run last.
  req GET "$BASE_URL/health" "User-Agent:Wget/1.21"
  expect "/health stays exempt: a bot-classified probe still answers 200" 200

  req GET "$BASE_URL/api"
  expect "a normal browser client passes" 200
  if printf '%s' "$HEADERS" | grep -qi '^x-arcjet-mode: *live'; then
    ok "Arcjet really decided, in LIVE mode (x-arcjet-mode: LIVE)"
  else
    bad "x-arcjet-mode: LIVE present" \
      "missing header = no decision at all: empty/invalid ARCJET_KEY, ARCJET_MODE=DRY_RUN, or an errored decision allowed through (ARCJET_FAIL_CLOSED=false). See: docker compose logs app | grep arcjet"
  fi

  for probe in "Scrapy/2.11.0 (+https://scrapy.org)" "HTTPie/3.2.4" "curl/8.5.0" "python-requests/2.32.3"; do
    req GET "$BASE_URL/api" "User-Agent:$probe"
    case "${STATUS:-}" in
      403) ok "$probe denied with 403 (detectBot)" ;;
      429) ok "$probe denied with 429 (rate bucket, still denied)" ;;
      200) bad "$probe is ALLOWED — protection is not enforcing" \
             "200 means no decision: check ARCJET_KEY / ARCJET_MODE / that this UA is in ARCJET_ALLOW_BOTS" ;;
      *) bad "$probe probe failed" "no HTTP response" ;;
    esac
  done

  echo "  ${c_d}...  HTTPie/curl being 403 is the DEFAULT (same as v1). To let your own tools"
  echo "       through, set ARCJET_ALLOW_BOTS=HTTPIE,CURL in .env.development and recreate the app.${c_0}"
  echo "  ${c_d}...  locked out after this run? the block is cached per IP: $COMPOSE restart app${c_0}"
fi

# ------------------------------------------------------------ summary -------
echo
echo "──────────────────────────────────────────────────────────"
printf " ${c_g}%d passed${c_0}  ${c_r}%d failed${c_0}  ${c_y}%d skipped${c_0}\n" "$pass_n" "$fail_n" "$skip_n"
echo "──────────────────────────────────────────────────────────"
if [ "$fail_n" -gt 0 ]; then
  echo "${c_d}Debug: $COMPOSE ps · $COMPOSE logs --tail=80 app · $COMPOSE logs --tail=80 neon-local${c_0}"
  exit 1
fi
echo "${c_g}✔ API answers end to end against the Neon Local branch.${c_0}"
