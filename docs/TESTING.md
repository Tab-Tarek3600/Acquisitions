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

Wanted: the full checklist instead of a single command? → [docs/ACCEPTANCE.md](ACCEPTANCE.md)
(prerequisites → stack up → DB → 17 functional assertions → HTTPie walkthrough → security
acceptance → production shape → data survival → teardown, with the expected output of each).

## 3. Run the HTTPie smoke test

```bash
bash scripts/smoke.sh            # or: npm run test:smoke
```

17 assertions over three sections (`--security` adds 7 more, `db` needs docker on the host):

| Section | What it proves |
| --- | --- |
| `http` | `/health`, `/`, `/api` answer, unknown route → 404, helmet headers present |
| `auth` | sign-up **201** → duplicate **409** → invalid payload **400** → wrong password **401** → unknown user **401** → sign-in **200** with the `token` cookie → sign-out **200** clearing it |
| `db` | `users` has rows, the password is a bcrypt hash, `drizzle.__drizzle_migrations` is populated, the e-mail uniqueness index exists |
| `security` (`--security`, or `--only security` to run just this) | `/health` answers to a bot-classified probe, a browser client passes **with** `x-arcjet-mode: LIVE`, and `Scrapy`, `HTTPie`, `curl`, `python-requests` are all **denied** (403, or 429 if the bucket is spent) |

```
✔ API answers end to end against the Neon Local branch.
 17 passed  0 failed  0 skipped
```

Useful flags:

```bash
bash scripts/smoke.sh --verbose        # print response bodies / created user id
bash scripts/smoke.sh --only http      # subset of sections (http auth db)
bash scripts/smoke.sh --no-db          # skip the psql section (e.g. remote URL)
bash scripts/smoke.sh --security       # verify Arcjet is enforcing: bots 403, your tools 200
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

### One command: is my Arcjet protection actually working?

```bash
npm run arcjet:verify                       # = bash scripts/arcjet-verify.sh
```

It asks the three questions that matter, over HTTP, exactly as a stranger would
experience them, and exits non-zero if any answer is wrong:

| check | question | healthy answer |
| --- | --- | --- |
| **MODE** | is a decision actually coming back from Arcjet, in LIVE mode? | `200` + `x-arcjet-mode: LIVE` + `x-arcjet-rule: ALLOW` |
| **RATE** | does the bucket deny you when you hammer the API? | `429` within the first ~6 requests, with `Retry-After` + `RateLimit-Limit` |
| **BOT** | is an automated client that is *not* allow-listed blocked? | `403` for `Scrapy/2.11.0` |

```
✔ Arcjet is live: decisions arrive, the bucket denies, unknown bots get 403.
```

Read the output carefully: a `200` from `/api` proves nothing on its own. **MODE is the
check that catches a protection that is configured but dead** — an empty/invalid
`ARCJET_KEY`, `ARCJET_MODE=DRY_RUN`, or an Arcjet API call that errored and was allowed
through by `ARCJET_FAIL_CLOSED=false` all answer `200` with **no `x-arcjet-mode` header**.
The script flags that as `FAIL`, not as success.

No key and no network needed for the *other* half — the HTTP mapping of each decision is
covered by an offline self-test that swaps in a scripted Arcjet client:

```bash
npm run arcjet:selftest     # 21 assertions: RATE_LIMIT→429 (+Retry-After, RateLimit-Limit),
                            # BOT/SHIELD→403, ERROR→200 in dev and →503 fail-closed,
                            # /health exempt, 10 clean requests stay 200
```

`arcjet:selftest` proves the middleware does the right thing *when* Arcjet denies;
`arcjet:verify` proves Arcjet really denies. You need both — a passing self-test with a
failing verify means the wiring is fine but the layer is dead (bad key, DRY_RUN, fail-open).

```bash
bash scripts/arcjet-verify.sh --base-url http://localhost:3000 --max 12     # more probes
bash scripts/arcjet-verify.sh --only mode,bot                               # subset
bash scripts/arcjet-verify.sh --recover      # then wait out the window and expect 200 again
```

Because a denial is cached per IP, the RATE probe (which deliberately trips the limit) can
mask the BOT probe: that combination is reported `INCONCLUSIVE`, not `FAIL`, and the script
prints the one command that clears it (`docker compose restart app`, then `--only bot`).

### Arcjet stays ON: why you got 403 everywhere, and the real fix

`src/config/arjet.js` runs in **`mode: "LIVE"` in every environment** — the WAF is never
disabled for convenience. The classic "every URL is 403, even in the browser" had **three**
causes, and the first one was a container artefact, not a client:

1. **The container blocked itself: the health probe.** `b7c42a8` registered `/health`
   *after* `app.use(securityMiddleware)` (`src/app.js` line 18 vs 25), and its Dockerfile had
   a `HEALTHCHECK` only on the **production** stage. My dockerization (`ee9b3ce`) kept that
   route order **and added a dev-stage `HEALTHCHECK --interval=15s`** running
   `wget -qO- …/health`. That is 4 bot-classified requests per minute against a guest bucket
   of 5/min — the probe alone exhausted the bucket, every denial was cached under the one
   fingerprint that `ARCJET_ENV=development` gives all private clients, and Chrome inherited
   it. Timeline, from `git show`:

   | commit | `/health` vs the middleware | dev-stage `HEALTHCHECK` |
   | --- | --- | --- |
   | `b7c42a8` (yours) | behind it (line 25 after line 18) | none — prod stage only, 30 s |
   | `ee9b3ce` → `3d1f2ad` (mine) | **still behind it** | **added, 15 s** ← the outage |
   | `6f5f89a` → HEAD | **answered before the middleware** | still 15 s, now harmless |

   So a v1 container never probed the WAF-protected route; mine did it fourteen times a
   minute. Rate limiting is the *only* rule that can be starved by an internal loop, and an
   internal loop is what a healthcheck is.

2. **`detectBot` names matter.** A catalogue bot (`CURL`, `HTTPIE`, `PYTHON_REQUESTS`,
   `WGET`, `Scrapy/…`, `AhrefsBot/…`) is denied unless it is in `allow` — and the original
   policy allows only `CATEGORY:SEARCH_ENGINE` + `CATEGORY:PREVIEW`, so HTTPie, curl and
   Scrapy all get 403 by design.

3. **A DENY is cached per client fingerprint, derived from the IP.** Inside Docker Desktop,
   HTTPie, curl and Chrome all arrive through the same NAT address, so one denied client
   blocks the others for the TTL. Reproduced locally:

   ```
   browser=200  curl=403  httpie=403  browser-after=403  browser+2.5s=403
   ```

`npm run arcjet:selftest` now asserts cause 1 cannot come back (the route order in
`src/app.js` is checked, and the probe is proven not to consume the bucket). You cannot
"test around" a cached block: the fix is to never *generate* one — which is why the probe is
answered before the middleware and why allow-listing a tool is an explicit
`ARCJET_ALLOW_BOTS` decision rather than a default. Rate limits are deliberately not relaxed
for development any more (see the table below):

You cannot "test around" a cached block, so the fix is **to never generate one from your own
clients** — allow-list the tool by name. Rate limits are deliberately *not* relaxed for
development any more (see the table below):

```ini
# .env.development
ARCJET_KEY=key_us_…                 # required for Arcjet to do anything
ARCJET_MODE=LIVE                    # default everywhere; DRY_RUN is a debug switch only
ARCJET_ENV=development              # fixes the "missing public IP" warning
ARCJET_ALLOW_BOTS=                  # empty = your original policy: tools get 403
ARCJET_GUEST_LIMIT=5                # same as production (5/10/20 + 5 per 2s)
ARCJET_BURST_MAX=5
ARCJET_FAIL_CLOSED=false            # prod default is true: unverifiable ⇒ 503, not pass
```

Measured against the shipped defaults, with the same key, code from `b7c42a8` vs code from
this branch — they now agree, which is the point:

| client | v1 (`b7c42a8`) | this branch, defaults | this branch with `ARCJET_ALLOW_BOTS=HTTPIE,CURL` |
| --- | --- | --- | --- |
| Chrome User-Agent on `/api` | 200 | **200** | 200 |
| any UA on `/health` | 403 (it sat behind the middleware) | **200** — registered before the middleware | 200 |
| `HTTPie/3.2.4` | 403 | **403** | 200 |
| `curl/8.5.0` | 403 | **403** | 200 |
| `python-requests/2.32.3` | 403 | **403** | 200 |
| `Scrapy/2.11.0` | 403 | **403** | 403 |
| 6th request in 2 s | 403 (all denials were 403) | **429** + `Retry-After` | 429 |

Two intentional differences from v1, both in the *reporting*, not in what is blocked:
rate-limit denials answer **429** instead of 403 (a 403 for "slow down" is what made the
cached per-IP block indistinguishable from a bot block), and `/health` is answered before
the middleware so the container healthcheck can never be blocked or spend your bucket.

The last row is read from the code (both use `mode: "LIVE"` + `interval: '2s', max: 5`); the
*counting* happens in Arcjet's service, so it is only observable with a real key — that is
what `arcjet:verify` does. Everything above it was measured here, and the two trees agreed
request for request (`browser×8 → 200 200 200 200 200 200 200 200`, `Scrapy → 403`).

Run it yourself:

```bash
bash scripts/smoke.sh --only security     # exactly the rows above, 3 + 4 requests
npm run arcjet:verify                     # MODE / RATE / BOT verdicts
```

Then, if you want the CLI tools to pass, add them by catalogue name and recreate the app:

```bash
npm run arcjet:bots -- scrapy postman monitor
npm run arcjet:bots                 # list categories
npm run arcjet:bots -- scrapy postman monitor
```

Then add it to `ARCJET_ALLOW_BOTS` (or, in production, to `ARCJET_BASE_ALLOW_BOTS` if the
client is legitimate, e.g. `CATEGORY:MONITOR` for your uptime checker).

**Reading a block instead of guessing.** The middleware reports which rule fired:

```
403 {"error":"Forbidden","message":"Automated request are not allowed","hint":"…ARCJET_ALLOW_BOTS…"}
429 {"error":"Too Many Requests","message":"Guest request limit exceeded (5 per minute). Slow down","limit":5}
```

```bash
docker compose logs app | grep -i "Arcjet denied"          # reason + UA + path + ip
docker compose logs app | grep -i "^\[arcjet\]"            # effective mode, allow-list size, limits
```

* Rate limiting answers **429** with `Retry-After`/`RateLimit-*`; bot/shield answers **403**.
  (Prefer 403 for rate limiting? It is one line in `src/middleware/security.middleware.js`.)
* Already locked out locally? `docker compose restart app` clears the in-process block cache.
* `characteristics: ["http.request.user_agent"]` looks like the perfect answer (a separate
  fingerprint per client) but the **local** analyzer cannot resolve it: it returns an error
  decision, which would skip the rules. Verified — so this project does not use it.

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
| every URL returns 403, browser included | Arcjet DENY cached per client IP, and Docker NATs every host client to one address (§4) | add your client to `ARCJET_ALLOW_BOTS` (`npm run arcjet:bots -- <name>`); `docker compose restart app` to clear the cached block |
| `certificate verify failed` from psql | self-signed cert on the local proxy | `?sslmode=no-verify` |
| `port is already allocated` | something else owns 3000/5432 | `APP_HOST_PORT=8080 POSTGRES_HOST_PORT=5433 docker compose up` |
| hot reload does nothing (macOS) | VirtioFS file events bug | Docker Desktop → Settings → Resources → File Sharing → **gRPC FUSE** |
