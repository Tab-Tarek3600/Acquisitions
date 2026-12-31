#!/usr/bin/env bash
# =============================================================================
# scripts/dev.sh — development lifecycle (app + Neon Local ephemeral branch)
# =============================================================================
#   bash scripts/dev.sh              # = up --build, then wait for /health
#   bash scripts/dev.sh up|down|status|logs|psql|migrate|generate|shell|clean
#
# Wraps docker compose with the checks a developer should not have to remember:
# Docker running, .env.development present, Neon API key set, branch created.
# =============================================================================
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.yml}"   # docker-compose.dev.yml = no bind mounts
ENV_FILE=".env.development"
APP_URL="http://localhost:${APP_HOST_PORT:-3000}"
DB_URL="postgres://neon:npg@localhost:${POSTGRES_HOST_PORT:-5432}/neondb?sslmode=no-verify"

c_err=$'\033[31m'; c_ok=$'\033[32m'; c_dim=$'\033[2m'; c_hi=$'\033[36m'; c_0=$'\033[0m'
die() { echo "${c_err}✖ $*${c_0}" >&2; exit 1; }
ok() { echo "${c_ok}✔${c_0} $*"; }
note() { echo "${c_dim}  $*${c_0}"; }

compose() { docker compose -f "$COMPOSE_FILE" "$@"; }

require_docker() {
  command -v docker >/dev/null 2>&1 || die "Docker is not installed (or not on PATH)."
  docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is required ('docker compose')."
  docker info >/dev/null 2>&1 || die "The Docker daemon is not running — start Docker Desktop (or your docker service) and retry."
}

# Create .env.development from the template and make sure it can actually reach Neon.
ensure_env() {
  if [ ! -f "$ENV_FILE" ]; then
    cp ".env.development.example" "$ENV_FILE"
    echo "${c_hi}Created ${ENV_FILE} from .env.development.example${c_0}"
    echo "Fill in NEON_API_KEY and NEON_PROJECT_ID (Neon Console → API Keys / Project Settings), then re-run."
    exit 1
  fi

  local key project
  key="$(sed -n 's/^NEON_API_KEY=//p' "$ENV_FILE" | tail -n1)"
  project="$(sed -n 's/^NEON_PROJECT_ID=//p' "$ENV_FILE" | tail -n1)"
  [ -n "$key" ] || die "NEON_API_KEY is empty in ${ENV_FILE}. Neon Local cannot create a branch without it."
  [ -n "$project" ] || die "NEON_PROJECT_ID is empty in ${ENV_FILE}. Find it in Neon Console → Project Settings → General."

  # Persistent-branch-per-git-branch needs this dir; harmless when unused.
  mkdir -p .neon_local
  grep -qxF '.neon_local/' .gitignore 2>/dev/null || echo ".neon_local/" >>.gitignore
}

wait_healthy() {
  local service="$1" tries="${2:-90}" id status
  for ((i = 1; i <= tries; i++)); do
    id="$(compose ps -q "$service" 2>/dev/null || true)"
    [ -n "$id" ] || { sleep 1; continue; }
    status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id" 2>/dev/null || echo unknown)"
    case "$status" in
      healthy | running) return 0 ;;
      exited | dead) die "$service exited — see: ${c_hi}bash scripts/dev.sh logs ${service}${c_0}" ;;
    esac
    sleep 1
  done
  return 1
}

cmd_up() {
  require_docker
  ensure_env
  echo "${c_hi}Starting the development stack (app + Neon Local)${c_0}"
  note "compose file : $COMPOSE_FILE"
  note "env file   : $ENV_FILE"
  note "ephemeral  : DELETE_BRANCH=$(sed -n 's/^DELETE_BRANCH=//p' "$ENV_FILE" | tail -n1) (branch is created on up, deleted on down)"
  echo
  compose up -d --build "$@"

  echo
  echo "Waiting for Neon Local to finish creating/waking the branch (usually 10-60s)…"
  wait_healthy neon-local 120 || die "Neon Local did not become healthy. Logs: bash scripts/dev.sh logs neon-local"
  ok "Neon Local is listening on ${POSTGRES_HOST_PORT:-5432}"

  echo "Waiting for the app (${APP_URL}/health)…"
  wait_healthy app 120 || die "The app did not become healthy. Logs: bash scripts/dev.sh logs app"
  ok "app is healthy"

  local mode; mode="$(sed -n 's/^ARCJET_MODE=//p' "$ENV_FILE" | tail -n1)"; mode="${mode:-LIVE}"
  local akey; akey="$(sed -n 's/^ARCJET_KEY=//p' "$ENV_FILE" | tail -n1)"
  if [ -z "$akey" ]; then
    echo "${c_y}⚠ ARCJET_KEY is empty in $ENV_FILE → Arcjet is disabled, nothing is checked.${c_0}"
    echo "${c_dim}  Security stays on in production (ARCJET_KEY is required there).${c_0}"
  else
    echo "${c_ok}Arcjet enabled (mode=$mode). HTTPie/curl are allow-listed via ARCJET_ALLOW_BOTS."
    echo "${c_dim}  Unknown bot names? npm run arcjet:bots -- <word>${c_0}"
  fi
  echo
  echo "──────────────────────────────────────────────────────────────"
  echo " API           ${c_hi}${APP_URL}${c_0}   (GET ${APP_URL}/health)"
  echo " Neon branch   ${c_hi}${DB_URL}${c_0}"
  echo " Watch logs    bash scripts/dev.sh logs"
  echo " Shell in app  bash scripts/dev.sh shell"
  echo " Hot reload    edit ./src — node --watch restarts inside the container"
  echo " Stop + delete branch:  bash scripts/dev.sh down"
  echo "──────────────────────────────────────────────────────────────"
  echo
  note "First start also runs drizzle migrations (AUTO_MIGRATE=true in $ENV_FILE)."
  compose ps
}

cmd_logs() { compose logs -f "$@"; }
cmd_status() { compose ps; }
cmd_down() {
  require_docker
  compose down "$@"
  ok "Stack stopped. With DELETE_BRANCH=true the ephemeral Neon branch is removed by the proxy on shutdown."
  note "Verify in Neon Console → Branches; leftovers from crashed containers expire automatically."
}
cmd_migrate() {
  compose exec -T app node scripts/migrate.js "$@"
  ok "migrations applied"
}
cmd_generate() {
  compose exec -T app npx drizzle-kit generate "$@"
  ok "migration files written to ./drizzle (bind-mounted, so they land on your host)"
}
cmd_psql() {
  command -v psql >/dev/null 2>&1 || die "psql not found on the host — run it in the container instead: bash scripts/dev.sh shell"
  psql "$DB_URL" "$@"
}
cmd_shell() { compose exec app sh; }
cmd_clean() {
  require_docker
  compose down -v --rmi local "$@"
  ok "Removed containers, anonymous volumes and the locally built dev image."
}

case "${1:-up}" in
  up) shift || true; cmd_up "$@" ;;
  down) shift || true; cmd_down "$@" ;;
  status | ps) shift || true; cmd_status "$@" ;;
  logs) shift || true; cmd_logs "$@" ;;
  migrate) shift || true; cmd_migrate "$@" ;;
  generate) shift || true; cmd_generate "$@" ;;
  psql) shift || true; cmd_psql "$@" ;;
  shell | exec) shift || true; cmd_shell ;;
  clean) shift || true; cmd_clean "$@" ;;
  help | -h | --help)
    sed -n '2,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
    ;;
  *) die "Unknown command '$1'. Try: up | down | status | logs | migrate | generate | psql | shell | clean" ;;
esac
