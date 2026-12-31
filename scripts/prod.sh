#!/usr/bin/env bash
# =============================================================================
# scripts/prod.sh — production lifecycle (app → Neon Cloud, no Neon Local)
# =============================================================================
#   bash scripts/prod.sh                    # = build + migrate + up -d
#   bash scripts/prod.sh deploy|build|migrate|status|logs|down|health
#
# Secrets are read from the environment first, then from .env.production.
# Nothing is hardcoded in a compose file or in the image.
# =============================================================================
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
ENV_FILE=".env.production"
IMAGE_TAG="${IMAGE_TAG:-latest}"
HOST_PORT="${APP_HOST_PORT:-3000}"

c_err=$'\033[31m'; c_ok=$'\033[32m'; c_dim=$'\033[2m'; c_hi=$'\033[36m'; c_0=$'\033[0m'
die() { echo "${c_err}✖ $*${c_0}" >&2; exit 1; }
ok() { echo "${c_ok}✔${c_0} $*"; }
note() { echo "${c_dim}  $*${c_0}"; }

compose() { IMAGE_TAG="$IMAGE_TAG" docker compose -f "$COMPOSE_FILE" "$@"; }

# Value of a variable: shell environment wins over the env file.
resolve() {
  local name="$1" value=""
  [ -n "${!name:-}" ] && { echo "${!name}"; return; }
  [ -f "$ENV_FILE" ] && value="$(sed -n "s/^${name}=//p" "$ENV_FILE" | tail -n1)"
  echo "${value}"
}

mask() { echo "$1" | sed -E 's#([^:/]+):([^@/]+)@#\1:••••@#'; }

require_docker() {
  command -v docker >/dev/null 2>&1 || die "Docker is not installed (or not on PATH)."
  docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is required ('docker compose')."
  docker info >/dev/null 2>&1 || die "The Docker daemon is not running."
}

# ---------------------------------------------------------------------------
# Guardrails: production must talk to Neon Cloud, with real injected secrets.
# ---------------------------------------------------------------------------
check_env() {
  local url secret host
  url="$(resolve DATABASE_URL)"
  secret="$(resolve JWT_SECRET)"

  if [ ! -f "$ENV_FILE" ] && [ -z "$url" ]; then
    echo "${c_hi}No ${ENV_FILE} found and DATABASE_URL is not exported.${c_0}"
    echo "Either export the production variables (platform secret store), or:"
    echo "  cp .env.production.example ${ENV_FILE}   # then fill in DATABASE_URL / JWT_SECRET / ARCJET_KEY"
    exit 1
  fi

  [ -n "$url" ] || die "DATABASE_URL is empty — export it or set it in ${ENV_FILE}."
  [ -n "$secret" ] || die "JWT_SECRET is empty — the app refuses to boot in production without it."
  [ -n "$(resolve ARCJET_KEY)" ] || die "ARCJET_KEY is empty — production must run with Arcjet enforced (src/config/env.js requires it)."
  [ "$secret" = "your_secret_key_please_change_in_production" ] && die "JWT_SECRET is still the insecure development fallback."

  host="$(printf '%s' "$url" | sed -nE 's#^[a-z]+://[^@]*@([^:/]+).*#\1#p')"
  case "$host" in
    neon-local | localhost | 127.0.0.1 | host.docker.internal)
      die "DATABASE_URL points at '${host}' — that is the Neon Local dev proxy. Production must use the Neon Cloud endpoint (…aws.neon.tech)."
      ;;
  esac
  case "$host" in
    *neon.tech) ok "DATABASE_URL → Neon Cloud endpoint ${host}" ;;
    *) note "DATABASE_URL host '${host}' is not a *.neon.tech endpoint (custom pgbouncer / pooler? double-check)." ;;
  esac
  note "database: $(mask "$url")"
  local amode; amode="$(resolve ARCJET_MODE)"; amode="${amode:-LIVE}"
  note "ARCJET_MODE: ${amode} — decisions are enforced"
}

wait_healthy() {
  local tries="${1:-60}" id status
  for ((i = 1; i <= tries; i++)); do
    id="$(compose ps -q app 2>/dev/null | head -n1 || true)"
    [ -n "$id" ] || { sleep 1; continue; }
    status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id" 2>/dev/null || echo unknown)"
    [ "$status" = "healthy" ] && return 0
    case "$status" in exited | dead) die "app exited — ${c_hi}bash scripts/prod.sh logs${c_0}" ;; esac
    sleep 1
  done
  return 1
}

cmd_build() { compose build; }

cmd_migrate() {
  echo "Applying drizzle/*.sql against Neon Cloud (one-shot container)…"
  compose --profile migrate run --rm migrate "$@"
  ok "migrations applied"
}

cmd_deploy() {
  require_docker
  check_env
  echo "${c_hi}Building acquisitions-app:${IMAGE_TAG}${c_0}"
  cmd_build
  if [ "${SKIP_MIGRATE:-0}" != "1" ]; then
    echo
    cmd_migrate
  fi
  echo
  compose up -d --remove-orphans "$@"
  echo
  echo "Waiting for the healthcheck (GET /health)…"
  wait_healthy 90 || die "app never became healthy — bash scripts/prod.sh logs"
  ok "app healthy on http://localhost:${HOST_PORT}"
  echo
  compose ps
  echo
  note "Logs    : bash scripts/prod.sh logs"
  note "Rollback: IMAGE_TAG=<previous> SKIP_MIGRATE=1 bash scripts/prod.sh deploy"
}

cmd_health() {
  curl -fsS "http://localhost:${HOST_PORT}/health" && echo || die "health check failed (is the app up? bash scripts/prod.sh status)"
}

case "${1:-deploy}" in
  deploy | up) shift || true; cmd_deploy "$@" ;;
  build) shift || true; cmd_build ;;
  migrate) shift || true; check_env; cmd_migrate "$@" ;;
  status | ps) shift || true; compose ps ;;
  logs) shift || true; compose logs -f --tail=200 "$@" ;;
  down)
    shift || true
    require_docker
    compose --profile migrate down "$@"
    ok "production stack stopped (the Neon Cloud database and its data are untouched)"
    ;;
  health) shift || true; cmd_health ;;
  shell) shift || true; compose exec app sh ;;
  help | -h | --help) sed -n '2,9p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' ;;
  *) die "Unknown command '$1'. Try: deploy | build | migrate | status | logs | down | health | shell" ;;
esac
