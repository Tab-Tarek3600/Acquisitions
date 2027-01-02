# Acquisitions API — Dockerised for Neon (Local in dev, Cloud in prod)

Express 5 + [Drizzle ORM](https://orm.drizzle.team) on Neon Postgres, using the Neon
serverless driver (`@neondatabase/serverless` + `drizzle-orm/neon-http`).

One image, two environments. The **only** thing that changes is `DATABASE_URL`
(plus `NODE_ENV`):

| | Development | Production |
| --- | --- | --- |
| Database | **Neon Local** proxy in Docker, backed by an **ephemeral Neon branch** | **Neon Cloud** endpoint (`*.neon.tech`) |
| Compose file | `docker-compose.yml` (hot reload) / `docker-compose.dev.yml` (baked code) | `docker-compose.prod.yml` |
| Dockerfile target | `dev` | `production` |
| Env file | `.env.development` | `.env.production` |
| `DATABASE_URL` | `postgres://neon:npg@neon-local:5432/neondb` | `postgres://<role>:<pass>@ep-xxx.<region>.aws.neon.tech/neondb?sslmode=require` |
| Driver endpoint used | `http://neon-local:5432/sql` (rewritten by `src/config/database.js`) | `https://ep-xxx…/sql` (driver default) |
| Proxy present? | yes — service `neon-local` | **no** — nothing local is deployed |
| Migrations | on boot (`AUTO_MIGRATE=true`) | one-shot `migrate` service at deploy time |

Docs for the proxy itself: <https://neon.com/docs/local/neon-local>.

> **Full acceptance runbook (10 phases, copy-paste)** → [`docs/ACCEPTANCE.md`](docs/ACCEPTANCE.md).
> **How do I know it works?** → [`docs/TESTING.md`](docs/TESTING.md). Short version:
> `docker compose up -d --build`, then `npm run test:smoke` (17 assertions over `/health`,
> the auth flow and the branch itself; add `--security` for 7 more that prove Arcjet still
> denies automated clients, or run `bash scripts/smoke.sh --only security` on its own).
> **Is the WAF actually protecting me?** → `npm run arcjet:verify`: three live checks —
> is a decision coming back (`x-arcjet-mode: LIVE`), does hammering get **429**, does an
> unknown bot get **403**. Exits non-zero if any of them is not really happening.

---

## 1. Prerequisites

- Docker Engine + Docker Compose v2 (`docker compose version`)
- A [Neon](https://console.neon.tech) project (the free plan is fine) and an **API key**
  that may create/delete branches — Neon Local provisions the ephemeral branch through
  the Neon API.

## 2. Run it locally (Neon Local)

```bash
# 1. one-time: create your dev env file
cp .env.development.example .env.development
#    then edit .env.development → NEON_API_KEY, NEON_PROJECT_ID  (PARENT_BRANCH_ID optional)

# 2. start the app + Neon Local proxy
docker compose up --build          # or: npm run dev:docker
```

`npm run dev:docker` (→ `scripts/dev.sh`) does the same thing but also checks that Docker
is running, that the Neon keys are filled in, and then waits until both the proxy and
`GET /health` are healthy before printing the URLs.

When it is up:

```bash
curl -s localhost:3000/health
# {"status":"OK","timestamp":"…","uptime":12.3}

psql 'postgres://neon:npg@localhost:5432/neondb?sslmode=no-verify'   # the ephemeral branch
```

How it works:

1. The `neon-local` container asks the Neon API for a **new ephemeral branch** of your
   project (parent = `PARENT_BRANCH_ID`, or the project's default branch when empty) and
   starts a proxy on `5432` that speaks both the Postgres wire protocol and Neon's
   serverless HTTP `/sql` API.
2. The `app` container waits for the proxy to be healthy (`depends_on: condition:
   service_healthy`), boots `node --watch`, applies `drizzle/*.sql` (`AUTO_MIGRATE=true`)
   and serves on `3000`.
3. `./src`, `./drizzle` and `./scripts` are bind-mounted, so editing a route reloads the
   server inside the container without a rebuild.
4. `docker compose down` stops the proxy, which **deletes the ephemeral branch**
   (`DELETE_BRANCH=true`). Every `up` therefore starts from a clean database.

Stop everything:

```bash
docker compose down            # or: npm run dev:docker:down
```

### Branch modes

| You want… | Set in `.env.development` | And in `docker-compose.yml` |
| --- | --- | --- |
| fresh DB on every start (default) | `DELETE_BRANCH=true`, `PARENT_BRANCH_ID=` or a branch id | nothing (the ephemeral default) |
| one persistent branch per git branch | `DELETE_BRANCH=false` | uncomment the two `volumes:` of `neon-local` (`.neon_local` + `.git/HEAD`); `.neon_local/` is gitignored |
| attach to an existing branch | `DELETE_BRANCH=false`, `BRANCH_ID=br-…` | nothing (mutually exclusive with `PARENT_BRANCH_ID`) |

## 3. How `DATABASE_URL` switches dev ↔ prod

The image contains no environment-specific code. `src/config/env.js` loads the env file
matching `NODE_ENV` and classifies the target; `src/config/database.js` then decides
whether the driver has to be redirected at the local proxy:

```js
// src/config/env.js — the decision
const localHosts = (process.env.NEON_LOCAL_HOSTS || 'neon-local,localhost,127.0.0.1,host.docker.internal').split(',');
export const isNeonLocal =
  process.env.NEON_LOCAL === 'true' || (!isProduction && localHosts.includes(dbHost));

// production + a local host = refuse to boot (no accidental proxy in prod)
if (isProduction && (looksLocal || forcedLocal)) throw new Error(…);
```

```js
// src/config/database.js — dev only
if (isNeonLocal) {
  neonConfig.fetchEndpoint = (host, port) => `http://${host}:${port}/sql`; // Neon Local is plain HTTP
  neonConfig.useSecureWebSocket = false;
  neonConfig.poolQueryViaFetch = true;
}
const sql = neon(databaseUrl);           // the same connection string in both envs
export const db = drizzle(sql);
```

| Environment | `DATABASE_URL` | Effect |
| --- | --- | --- |
| dev (compose) | `postgres://neon:npg@neon-local:5432/neondb` | `neon-local` resolves on the Compose network → queries POST to `http://neon-local:5432/sql` → ephemeral branch |
| dev (on the host, no container) | `postgres://neon:npg@localhost:5432/neondb` | same proxy, published on `localhost:5432` |
| prod | `postgres://<role>:<pass>@ep-xxx.<region>.aws.neon.tech/neondb?sslmode=require` | no overrides → driver POSTs to `https://ep-xxx…/sql`, Neon Cloud serverless |

Prove it without Docker:

```bash
npm run env:check                          # reads .env.development
npm run env:check -- --env=production      # reads .env.production
```

```
NODE_ENV            development
DATABASE_URL        postgres://neon:••••@neon-local:5432/neondb
Database target     Neon Local (Docker proxy)
Endpoint rewrite    neonConfig.fetchEndpoint → http://neon-local:5432/sql
AUTO_MIGRATE        true
```

## 4. Image layout (`Dockerfile`)

Multi-stage; `docker build --target <stage> .` (Compose does it for you).

| Stage | Base | Contains | Used by |
| --- | --- | --- | --- |
| `deps` | `node:22-alpine` + toolchain | full `npm ci` (dev deps included) | copied into `dev` only |
| `prod-deps` | `node:22-alpine` + toolchain | `npm ci --omit=dev` | copied into `production` only |
| `dev` | `node:22-alpine` | `node_modules`, `src`, `drizzle`, `scripts`, `drizzle.config.js`, `NODE_ENV=development`, healthcheck, `npm run dev` | `docker-compose.yml`, `docker-compose.dev.yml` |
| `production` | `node:22-alpine` | runtime `node_modules`, `src`, `drizzle`, `scripts`, `NODE_ENV=production`, healthcheck, `node src/index.js` | `docker-compose.prod.yml` |

Notes:

- Runs as the unprivileged `node` user; `init: true` in Compose forwards signals so
  SIGTERM closes the HTTP server gracefully.
- `.dockerignore` excludes `.env*`, `node_modules`, `logs` and `.git`, so **no secret is
  ever baked into a layer**.
- `HEALTHCHECK` probes `GET /health` with busybox `wget` (no `curl` needed).
- Native modules: `bcrypt` ships musl prebuilds, so Alpine needs no compiler; the `deps`
  stages still install `python3/make/g++` as a fallback and are not part of the runtime images.

## 5. Compose files

| File | Project name | Services | Use |
| --- | --- | --- | --- |
| `docker-compose.yml` | `acquisitions-dev` | `app` (target `dev`, bind mounts) + `neon-local` | daily development, hot reload |
| `docker-compose.dev.yml` | `acquisitions-dev-image` | `app` (target `dev`, code baked in) + `neon-local` | CI, testing the build artefact |
| `docker-compose.prod.yml` | `acquisitions-prod` | `app` (target `production`) + optional `migrate` one-shot | deploying against Neon Cloud |

```bash
# development
docker compose up -d --build --wait                    # implicit docker-compose.yml
docker compose -f docker-compose.dev.yml up --build    # same stack, no bind mounts
docker compose logs -f app
docker compose exec app node scripts/migrate.js
docker compose exec app npx drizzle-kit generate

# production
docker compose -f docker-compose.prod.yml --profile migrate run --rm migrate
docker compose -f docker-compose.prod.yml up -d --build
```

Knobs (all optional, no `.env` needed on the host because every interpolation has a
default): `APP_HOST_PORT` (published API port), `POSTGRES_HOST_PORT` (published proxy
port), `NEON_LOCAL_VERSION` (pin the proxy image), `IMAGE_TAG` (prod image tag).

## 6. Migrations

`npm run db:migrate` runs **`scripts/migrate.js`**, which applies `drizzle/*.sql` through
the same serverless HTTP client as the app. That works against both the local proxy and
Neon Cloud.

```bash
npm run db:generate                                            # author SQL from src/models
docker compose exec app npm run db:migrate                      # dev branch
docker compose -f docker-compose.prod.yml --profile migrate run --rm migrate   # prod
```

> `drizzle-kit migrate` is **not** used: drizzle-kit needs a TCP driver and this project
> only installs the Neon HTTP driver (Neon Local exposes the serverless `/sql` endpoint).
> If you prefer drizzle-kit, `npm i -D pg`, then `DRIZZLE_DRIVER=pg npx drizzle-kit migrate`
> with `DATABASE_URL=postgres://neon:npg@localhost:5432/neondb?sslmode=no-verify`.

## 7. Deploy to production (Neon Cloud)

```bash
cp .env.production.example .env.production
$EDITOR .env.production    # DATABASE_URL from Neon Console → Connection Details, JWT_SECRET, ARCJET_KEY
bash scripts/prod.sh       # build → migrate → up -d → wait for healthy
```

`scripts/prod.sh` refuses to deploy when `JWT_SECRET` is missing (or still the insecure
dev fallback) and when `DATABASE_URL` points at `neon-local`/`localhost` — the app itself
has the same guard, so a misconfigured deploy fails fast instead of quietly using a proxy
that does not exist.

**Prefer the platform's secret store** (ECS, Railway, Fly.io, Cloud Run, Kubernetes):
inject `DATABASE_URL`, `JWT_SECRET`, `ARCJET_KEY` as environment variables and drop the
`env_file:` line from `docker-compose.prod.yml`. Compose can also read a secret file
outside the repo:

```bash
docker compose -f docker-compose.prod.yml --env-file /run/secrets/prod.env up -d
```

Plain `docker run`, without Compose:

```bash
docker build --target production -t acquisitions-app:1.0.0 .
docker run -d --init -p 3000:3000 \
  -e NODE_ENV=production -e PORT=3000 \
  -e DATABASE_URL="$DATABASE_URL" -e JWT_SECRET="$JWT_SECRET" -e ARCJET_KEY="$ARCJET_KEY" \
  acquisitions-app:1.0.0
```

Roll back by redeploying the previous tag (schema migrations should stay
backwards-compatible):

```bash
IMAGE_TAG=1.0.0 SKIP_MIGRATE=1 bash scripts/prod.sh
```

CI sketch (GitHub Actions):

```yaml
- run: docker build --target production -t acquisitions-app:${{ github.sha }} .
- run: docker compose -f docker-compose.prod.yml --profile migrate run --rm migrate
  env:
    DATABASE_URL: ${{ secrets.DATABASE_URL }}
    JWT_SECRET: ${{ secrets.JWT_SECRET }}
    ARCJET_KEY: ${{ secrets.ARCJET_KEY }}
```

## 8. Environment variables

| Variable | Dev | Prod | Notes |
| --- | --- | --- | --- |
| `NODE_ENV` | `development` | `production` | selects the env file and the proxy guard |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | same | in-container listen address |
| `DATABASE_URL` | `postgres://neon:npg@neon-local:5432/neondb` | Neon Cloud URL | **the dev/prod switch** |
| `JWT_SECRET` | dev value | required, injected | app refuses to boot without it in prod |
| `ARCJET_KEY` | your key | required (boot fails without it) | empty in dev = Arcjet does nothing |
| `LOG_LEVEL`, `LOG_TO_STDOUT` | `debug`, `true` | `info`, `true` | containers must log to stdout |
| `ARCJET_MODE` | `LIVE` | `LIVE` | enforcement everywhere; `DRY_RUN` is a temporary debug switch |
| `ARCJET_ENV` | `development` | `production` | lets the SDK use a private client IP |
| `ARCJET_ALLOW_BOTS` | **empty** (= your original `b7c42a8` policy: HTTPie, curl, Scrapy all get 403) | empty | list `HTTPIE,CURL,POSTMAN` here if you want your own tools to pass; a startup WARNING then names them |
| `ARCJET_GUEST_LIMIT` / `_USER_` / `_ADMIN_` | 5/10/20 per min | 5/10/20 per min | **same policy in both** (the original `b7c42a8` numbers); denials answer **429** with `Retry-After` |
| `ARCJET_BURST_MAX` / `_INTERVAL_` | 5 per 2s | 5 per 2s | coarse burst guard; widen only for a load test |
| `ARCJET_FAIL_CLOSED` | `false` | `true` | when Arcjet itself cannot decide: 503 (prod) vs allow (dev) |
| `AUTO_MIGRATE` | `true` | `false` | apply `drizzle/*.sql` on boot? |
| `MIGRATE_RETRIES` | `60` | `10` | branch wake-up can be slow |
| `NEON_API_KEY`, `NEON_PROJECT_ID`, `PARENT_BRANCH_ID` / `BRANCH_ID`, `DELETE_BRANCH` | used by the proxy container | **unused** | see Neon Local docs |
| `NEON_LOCAL_HOSTS`, `NEON_LOCAL` | optional overrides | keep unset | force/extend local detection |

Files that exist in the repo: `.env.exemple` (variable reference),
`.env.development.example`, `.env.production.example` (templates, tracked). The live
`.env`, `.env.development` and `.env.production` are gitignored, along with `logs/` and
`.neon_local/`.

## 9. Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| build: `EACCES: permission denied, mkdir '/app/node_modules'` | the image ran `npm ci` as `node` inside a root-owned `WORKDIR`; the current Dockerfile does `chown node:node /app` first — rebuild with `docker compose build --no-cache` |
| `env file .env.development not found` | `cp .env.development.example .env.development` |
| proxy never becomes healthy | `NEON_API_KEY`/`NEON_PROJECT_ID` empty or branch rights missing → `docker compose logs neon-local` |
| `Error connecting to database` on the first requests | the ephemeral branch is still waking up; `AUTO_MIGRATE` retries up to `MIGRATE_RETRIES` times |
| `getaddrinfo ENOTFOUND neon-local` | you are running the app on the host, not in Compose → use `localhost:5432` or `docker compose exec app …` |
| nothing is ever blocked (a real risk, not a good sign) | `npm run arcjet:verify` — a `200` with **no `x-arcjet-mode` header** means Arcjet never decided: empty/invalid `ARCJET_KEY`, `ARCJET_MODE=DRY_RUN`, or an errored decision allowed by `ARCJET_FAIL_CLOSED=false`. The boot banner (`docker compose logs app | grep arcjet`) prints the effective mode, limits and any relaxed override |
| every URL is 403, browser included | In this project it started with the **container itself**: my dev `HEALTHCHECK` (15 s) probed `/health` while that route still sat *behind* `securityMiddleware`, so 4 bot-classified probes/min drained the 5/min guest bucket and the denial was cached for every client on the shared Docker IP. `src/app.js` now answers `/health` before the middleware (asserted by `npm run arcjet:selftest`). Then the ordinary cause: that is the **intended default** (`b7c42a8` policy): `detectBot` denies HTTPie/curl by catalogue name and caches the DENY per client fingerprint — Docker NATs all your host clients through one address, so the browser inherits the block. It is not a bug to fix by weakening Arcjet: allow the tools you actually use (`ARCJET_ALLOW_BOTS=HTTPIE,CURL`, ids via `npm run arcjet:bots -- <name>`) and `docker compose restart app` to clear the cached block |
| `production must not use Neon Local` | `DATABASE_URL` host is local while `NODE_ENV=production` → point it at the `*.neon.tech` endpoint |
| psql: `certificate verify failed` | Neon Local uses a self-signed cert → add `?sslmode=no-verify` |
| hot reload does not fire | Docker Desktop on Mac: file sharing must use **gRPC FUSE**, not VirtioFS; `docker compose restart app` as a workaround |
| port `5432`/`3000` already in use | `POSTGRES_HOST_PORT=5433 APP_HOST_PORT=3001 docker compose up` |
| left-over ephemeral branches | a crashed container can skip cleanup; delete the branch in Neon Console (`docker compose down` is the normal path) |

## 10. npm scripts

```
npm run dev                  host dev server (needs a reachable DATABASE_URL)
npm start                    host production server
npm run dev:docker           scripts/dev.sh up   — app + Neon Local, waits for health
npm run dev:docker:down      scripts/dev.sh down
npm run dev:docker:logs      scripts/dev.sh logs
npm run prod:docker          scripts/prod.sh     — validate env, migrate, deploy
npm run prod:docker:migrate  scripts/prod.sh migrate
npm run prod:docker:down     scripts/prod.sh down
npm run env:check            show the resolved database target, no boot
npm run test:smoke           scripts/smoke.sh — HTTPie end-to-end test (see docs/TESTING.md)
npm run arcjet:verify        scripts/arcjet-verify.sh — prove the rate limit + bot rule bite
npm run arcjet:selftest      scripts/arcjet-selftest/ — offline middleware test (no key)
# see docs/ACCEPTANCE.md for the full 10-phase acceptance runbook
npm run db:generate          drizzle-kit generate (writes ./drizzle)
npm run db:migrate           scripts/migrate.js (serverless HTTP, works for dev & prod)
```

`scripts/dev.sh up|down|status|logs|migrate|generate|psql|shell|clean` and
`scripts/prod.sh deploy|build|migrate|status|logs|health|shell|down` accept the usual
extra arguments.
