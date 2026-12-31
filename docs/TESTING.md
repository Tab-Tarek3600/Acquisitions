# Testing the Docker + Neon setup

Everything below is meant to be run from the repository root. Two things are checked:
the **infrastructure** (image, containers, ephemeral Neon branch) and the **API**
(HTTPie requests that prove the app really reads/writes the branch).

Tools you need: Docker + Compose v2, HTTPie (`http`), and optionally `psql` and `jq`.

---

## 0. One-time: the env file

```bash
cp .env.development.example .env.development
```

Fill in the two values Neon Local needs (everything else already works):

```ini
NEON_API_KEY=napi_…          # Neon Console → Account Settings → API Keys
NEON_PROJECT_ID=holy-grass-…  # Neon Console → Project Settings → General
PARENT_BRANCH_ID=            # empty = the project's default branch
```

`DATABASE_URL` is already correct for the container network:

```ini
DATABASE_URL=postgres://neon:npg@neon-local:5432/neondb
```

> `scripts/dev.sh` creates this file for you if it is missing and refuses to start when
> the Neon keys are still empty.

## 1. Build and start the dev stack

```bash
docker compose up -d --build
docker compose ps
```

Expected: both `app` and `neon-local` **healthy** (the proxy needs 10–60 s the first time,
it is creating the branch).

```
NAME                        STATUS
acquisitions-dev-app-1      Up (healthy)
acquisitions-neon-local     Up (healthy)
```

Prefer a single command that waits and validates everything?

```bash
bash scripts/dev.sh          # = npm run dev:docker
```

## 2. Prove Neon Local is doing its job

```bash
# 2.1 the proxy created a branch and is listening
docker compose logs neon-local | grep -iE "branch|ready|proxy" | tail -10

# 2.2 the app connected through the HTTP endpoint (this is the dev↔prod switch)
docker compose logs app | grep -E "\[db\]|\[env\]"

# 2.3 migrations ran automatically on boot
docker compose logs app | grep "migrations applied"
```

`2.2` must print:

```
[db] NODE_ENV=development → Neon Local proxy http://neon-local:5432/sql (neondb)
[db] migrations applied (first try)
```

Then look at your **Neon Console → Branches**: there is a new ephemeral branch that did not
exist before (`delete-after-…`). That branch is the dev database.

Optional, from the host (port 5432 is published):

```bash
psql 'postgres://neon:npg@localhost:5432/neondb?sslmode=no-verify' -c '\dt'
psql 'postgres://neon:npg@localhost:5432/neondb?sslmode=no-verify' -c 'table drizzle.__drizzle_migrations'
```

or inside the proxy container (it ships `psql`):

```bash
docker compose exec neon-local psql 'postgres://neon:npg@localhost:5432/neondb?sslmode=no-verify' -c 'select version()'
```

## 3. Run the HTTPie smoke test

```bash
bash scripts/smoke.sh            # or: npm run test:smoke
```

17 assertions over three sections:

| Section | What it proves |
| --- | --- |
| `http` | `/health`, `/`, `/api` answer, unknown route → 404, helmet headers present |
| `auth` | sign-up **201** → duplicate **409** → invalid payload **400** → wrong password **401** → unknown user **401** → sign-in **200** with the `token` cookie → sign-out **200** clearing it |
| `db` | `users` has rows, the password is a bcrypt hash, `drizzle.__drizzle_migrations` is populated, the e-mail uniqueness index exists |

```
✔ API answers end to end against the Neon Local branch.
 17 passed  0 failed  0 skipped
```

Useful flags:

```bash
bash scripts/smoke.sh --verbose        # print response bodies / created user id
bash scripts/smoke.sh --only http      # subset of sections (http auth db)
bash scripts/smoke.sh --no-db          # skip the psql section (e.g. remote URL)
bash scripts/smoke.sh --ratelimit      # fire 8 rapid calls, expect 403s from Arcjet
bash scripts/smoke.sh --base-url http://localhost:8080   # custom port
```

The auth section really writes to the ephemeral branch, so `docker compose exec neon-local
psql … -c 'table users'` afterwards shows the row with a `$2b$…` hash.

## 4. Manual HTTPie requests (what the smoke test runs)

```bash
BASE=http://localhost:3000
UA='User-Agent:Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36'

http $BASE/health
http $BASE/api
http POST $BASE/api/auth/sign-up $UA name="Tarek" email=tarek@example.com password=Passw0rd!23456 role=user
http POST $BASE/api/auth/sign-in $UA email=tarek@example.com password=Passw0rd!23456
http POST $BASE/api/auth/sign-out $UA
# negative cases
http POST $BASE/api/auth/sign-up $UA name=A email=nope password=123      # 400
http POST $BASE/api/auth/sign-in $UA email=tarek@example.com password=no # 401
```

Expected status codes: `200 200 201 200 200 400 401`.

### If every URL answers 403 (the classic Docker gotcha)

`src/config/arjet.js` runs `detectBot`/`shield`, and `src/middleware/security.middleware.js`
adds a **5 requests/minute guest window**. Two verified behaviours make this painful locally:

1. **Arcjet caches a DENY per client fingerprint (derived from the client IP).** One
   request from a bot-classified User-Agent poisons the cache, and then *every* later
   request — including your browser — gets 403 for the TTL:

   ```
   1 HTTPie/call  -> 403   (bot)
   2 browser      -> 403   ← same NAT'ed Docker IP, cached block
   ```
2. **Docker Desktop NATs every host request to one client IP**, so HTTPie, curl and your
   browser share a single rate-limit bucket *and* a single cached block.

Which rule fired is visible in the body and in the logs:

```bash
docker compose logs app | grep -icE "Bot request blocked|Rate limit exceeded|Shield Blocked"
docker compose logs app | grep -iE "Dry run mode"        # DRY_RUN: logged, not enforced
```

| 403 body `message` | Rule | Notes |
| --- | --- | --- |
| `Automated request are not allowed` | `detectBot` | your User-Agent is on the bot list (HTTPie, curl, Postman, python-requests) |
| `Guest request limit exceeded (5 per minute). Slow down` | `slidingWindow` | shared IP + no `req.user` yet, so everything counts as guest |
| `Request blocked by security policy` | `shield` | payload looked like an attack (SQLi, etc.) |

**Default (and the fix): outside production the mode is `DRY_RUN`.** Decisions are computed
and logged but never enforced, so a filled-in `ARCJET_KEY` cannot lock you out of your own
dev container:

```ini
# .env.development
ARCJET_KEY=                 # empty → Arcjet disabled entirely
ARCJET_MODE=DRY_RUN         # LIVE would enforce; DRY_RUN logs "Decision was: DENY"
ARCJET_ENV=development      # silences the "missing public IP" warning
```

Verified with a key set + `ARCJET_MODE=DRY_RUN`: `curl`, `HTTPie/3.2.4` and browser User-Agents
all get `200`, 10 rapid requests still `200`, and the log shows
`Dry run mode is enabled for "BOT" rule. Overriding decision. Decision was: DENY`.

`/health` is also registered **before** the security middleware (`src/app.js`), so the
Dockerfile `HEALTHCHECK` can never consume guest quota or be blocked — otherwise the
container would be marked unhealthy because of its own monitoring traffic.

To test the real protection (expect 403s, and remember the block is cached for a while):

```bash
bash scripts/smoke.sh --arcjet-live
# or: ARCJET_MODE=LIVE docker compose up -d app
```

Production keeps enforcing: `ARCJET_MODE` defaults to `LIVE` when `NODE_ENV=production`.

## 5. Prove the dev → prod switch without deploying

```bash
npm run env:check -- --env=development
npm run env:check -- --env=production
```

Two more proofs that production really cannot use the local proxy:

```bash
# refuses to boot: production + neon-local host
docker build --target production -t acquisitions-app:test .
docker run --rm -e NODE_ENV=production -e JWT_SECRET=x \
  -e DATABASE_URL='postgres://neon:npg@neon-local:5432/neondb' acquisitions-app:test
# → ✖ NODE_ENV=production but DATABASE_URL points at "neon-local" …

# the prod stack contains no proxy service at all
docker compose -f docker-compose.prod.yml config | grep -c neon_local   # → 0
```

## 6. Production against a real Neon Cloud branch

```bash
cp .env.production.example .env.production
# DATABASE_URL=postgres://<role>:<pass>@ep-xxx.<region>.aws.neon.tech/neondb?sslmode=require
# JWT_SECRET=…, ARCJET_KEY=…

bash scripts/prod.sh                                  # build → migrate → up → health
bash scripts/smoke.sh --no-db --email prod-check@example.com   # same suite, Neon Cloud
```

`scripts/prod.sh` stops you if `JWT_SECRET` is missing/still the dev fallback or if
`DATABASE_URL` points at a local host. To migrate separately:

```bash
docker compose -f docker-compose.prod.yml --profile migrate run --rm migrate
```

## 7. Teardown — the ephemeral branch disappears

```bash
bash scripts/dev.sh down        # = docker compose down
```

`DELETE_BRANCH=true` makes the proxy delete the branch it created. Start it again
(`docker compose up`) and you have a **fresh database**: `smoke.sh` sign-up succeeds with the
same e-mail it used before, and `select count(*) from users` is back to `1` (only the new row).

## 8. Troubleshooting matrix

| Symptom | Where it comes from | Fix |
| --- | --- | --- |
| `EACCES … mkdir '/app/node_modules'` during build | old image layer: `/app` was root-owned while `npm ci` ran as `node` | rebuild with the current Dockerfile (`RUN mkdir -p /app && chown node:node /app`); `docker compose build --no-cache` if the layer is cached |
| `env file .env.development not found` | file never created | step 0, or `bash scripts/dev.sh` |
| `neon-local` never healthy | empty/invalid `NEON_API_KEY`, `NEON_PROJECT_ID`, or a key without branch rights | `docker compose logs neon-local`, check the key in the console |
| app exits with `DATABASE_URL is required` | `.env.development` lacks the URL / not passed | check `docker compose exec app env \| grep DATABASE_URL` |
| `getaddrinfo ENOTFOUND neon-local` | running the app on the host instead of in Compose | use `postgres://neon:npg@localhost:5432/neondb?sslmode=no-verify` on the host |
| every URL returns 403, browser included | cached Arcjet DENY on the shared Docker NAT IP (§4) | `ARCJET_MODE=DRY_RUN` (dev default) or leave `ARCJET_KEY` empty; the block expires on its own TTL |
| `certificate verify failed` from psql | self-signed cert on the local proxy | `?sslmode=no-verify` |
| `port is already allocated` | something else owns 3000/5432 | `APP_HOST_PORT=8080 POSTGRES_HOST_PORT=5433 docker compose up` |
| hot reload does nothing (macOS) | VirtioFS file events bug | Docker Desktop → Settings → Resources → File Sharing → **gRPC FUSE** |
