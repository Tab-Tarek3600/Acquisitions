# Acceptance runbook — testing the whole project

Ordered phases, each with the command and the result that proves it passed. Copy-paste top
to bottom. Everything is shell + HTTPie; nothing here edits the app.

Repo: `~/Documents/DevOps/Acquisitions` · branch `main` (or `arena/537ed6a6-acquisitions`)
Stack: Express 5 + Drizzle + `@neondatabase/serverless`, Arcjet WAF, Neon Local in dev.

Quick map of what the app actually serves (there is **no** `/api/acquisitions` route yet):

| method | path | needs auth | notes |
| --- | --- | --- | --- |
| GET | `/health` | no | answered **before** the WAF, so it can never be blocked |
| GET | `/` | yes (WAF) | plain text |
| GET | `/api` | yes (WAF) | JSON liveness |
| POST | `/api/auth/sign-up` | yes (WAF) | `name`, `email`, `password`, optional `role` (`user`\|`admin`) |
| POST | `/api/auth/sign-in` | yes (WAF) | sets the `token` cookie |
| POST | `/api/auth/sign-out` | yes (WAF) | clears it |
| GET | `/api/users` | yes (WAF) | **public**: returns every user's e-mail/role |
| GET/PUT/DELETE | `/api/users/:id` | yes (WAF) | stubs (`res.send(...)`) |

---

## Phase 0 — prerequisites

```bash
node -v                 # expect v20+ (this project was verified on 22.x)
npm -v
docker version --format '{{.Server.Version}}'   # Docker Desktop must be running
http --version          # 3.2.x
git status --short      # clean tree

# ports 3000 and 5432 free?  (if not: APP_HOST_PORT=3001 POSTGRES_HOST_PORT=5433 for everything below)
docker ps --format '{{.Names}} {{.Ports}}'

# the file that decides whether Arcjet protects anything:
grep -E '^(ARCJET_KEY|ARCJET_MODE|ARCJET_ENV|ARCJET_ALLOW_BOTS|ARCJET_(GUEST|USER|ADMIN)_LIMIT|ARCJET_BURST_MAX|NEON_PROJECT_ID|DELETE_BRANCH)=' .env.development
```

**Pass:** `ARCJET_KEY=key_us_…` non-empty, `ARCJET_MODE=LIVE`, `ARCJET_ALLOW_BOTS` **empty**,
limits 5/10/20, burst 5, `NEON_API_KEY` + `NEON_PROJECT_ID` set.

> If `ARCJET_ALLOW_BOTS` still lists `HTTPIE,CURL,…` or the limits read 120/300/600, you are
> running the old relaxed template — fix it and `docker compose up -d --force-recreate app`
> before anything else in this document.

## Phase 1 — offline, no Docker, no key

```bash
npm ci
npm run arcjet:selftest        # 26 assertions
npm run env:check              # shows which DATABASE_URL/target the app will use
npm run lint                   # repo baseline is NOT clean (pre-existing style debt in
                               # src/routers|services|validations) — compare, don't chase
node --input-type=module -e "
process.env.NODE_ENV='development'; process.env.ARCJET_KEY='key_us_x';
const m = await import('./src/config/arjet.js');
console.log({ limits: m.rateLimits, burst: m.burst, botAllow: m.botAllow, relaxed: m.relaxedLimits() });"
```

**Pass:**

* `✔ every Arcjet decision maps to the documented HTTP answer`, exit 0 — this is what proves
  `RATE_LIMIT→429`, `BOT/SHIELD→403`, `ERROR→200` (dev) / `503` (fail-closed), `/health` exempt,
  and that `/health` stays registered before `securityMiddleware`.
* the last command prints `limits: { guest: 5, user: 10, admin: 20 }`, `burst: { interval: '2s', max: 5 }`,
  `botAllow: [ 'CATEGORY:SEARCH_ENGINE', 'CATEGORY:PREVIEW' ]`, `relaxed: []` — i.e. your
  original `b7c42a8` policy.

## Phase 2 — bring the dev stack up

`scripts/dev.sh` uses `COMPOSE_FILE=docker-compose.yml` by default (the dev variant with bind
mounts for hot reload). `docker-compose.dev.yml` is the no-mount variant — if you use it, add
`-f docker-compose.dev.yml` to every `docker compose` call below.

```bash
bash scripts/dev.sh                       # = build + up -d + wait for /healthy
docker compose ps
docker compose logs app | grep -a '\[arcjet\]'
docker compose logs app | grep -a '\[db\]'
```

**Pass:**

```
NAME                     STATUS
acquisitions-app         Up … (healthy)
acquisitions-neon-local  Up … (healthy)
```

```
[arcjet] enabled mode=LIVE bots=2 limits=guest:5/min,user:10/min,admin:20/min burst=5/2s failClosed=false
[db] NODE_ENV=development → Neon Local proxy http://neon-local:5432/sql (neondb)
```

No `WARNING relaxed rate limits`, no `WARNING … allow-listed`, no `DISABLED (no ARCJET_KEY)`.
`up` returning without a timeout already proves the healthcheck passes — which is the fix for
"the container blocks itself through `/health`".

## Phase 3 — database (the Neon Local branch)

```bash
bash scripts/dev.sh psql
> \dt
> select id, email, role, created_at from users order by id;
> select count(*) from drizzle.__drizzle_migrations;
> \d users
```

**Pass:** tables `users` (+ `acquisitions` if your schema has it) exist; `users.role` exists;
`__drizzle_migrations` is non-empty (if it is 0 and you never set `AUTO_MIGRATE=true`, run
`bash scripts/dev.sh migrate`). `users` being **empty** is normal for a fresh branch — there is
no seed script; Phase 4 creates rows.

Persistence trap (measured, not opinion): `neondatabase/neon_local` runs `branch_cleanup()` on
SIGTERM when `DELETE_BRANCH=true`, so `stop`, `restart`, `down` **and** quitting Docker Desktop
all delete the remote branch → your rows are gone next start. See Phase 8.

## Phase 4 — functional smoke test (17 assertions)

The suite sends ~30 requests, which is more than the strict 5/min bucket allows, so run it
against a temporarily widened container — that is the only legitimate use of the override:

```bash
ARCJET_GUEST_LIMIT=400 ARCJET_BURST_MAX=200 \
  docker compose up -d --no-deps --force-recreate app

npm run test:smoke -- --verbose
npm run test:smoke -- --no-db            # if docker exec/psql is awkward
bash scripts/smoke.sh --base-url http://localhost:3000 --only http,auth
```

**Pass:** `✔ API answers end to end against the Neon Local branch.` / `17 passed  0 failed`.
`--verbose` prints the created user id and each body. A `429`/`403` here now prints its own
explanation instead of a bare status mismatch. Then restore the strict container:

```bash
docker compose up -d --no-deps --force-recreate app
```

## Phase 5 — manual HTTPie walkthrough (auth + users)

```bash
B=http://localhost:3000
UA='Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
E="tester+$(date +%s)@example.com"; P='Passw0rd!23456'

http GET  $B/health  User-Agent:"Wget/1.21"                 # → 200 (exempt from the WAF)
http GET  $B/api     User-Agent:"$UA"                       # → 200 + x-arcjet-mode: LIVE
http POST $B/api/auth/sign-up User-Agent:"$UA" name="Tarek" email=$E password=$P role=user
http POST $B/api/auth/sign-up User-Agent:"$UA" name="Tarek" email=$E password=$P      # → 409
http POST $B/api/auth/sign-up User-Agent:"$UA" name=A email=nope password=123         # → 400
http POST $B/api/auth/sign-in User-Agent:"$UA" email=$E password=wrong                # → 401
http POST $B/api/auth/sign-in User-Agent:"$UA" email=$E password=$P                   # → 200 + Set-Cookie token
http GET  $B/api/users User-Agent:"$UA"                     # → 200 { message, users, count }
http GET  $B/api/users/1 User-Agent:"$UA"                   # → the current stub text
http GET  $B/nope     User-Agent:"$UA"                      # → 404
```

**Pass:** statuses exactly as annotated; the sign-up row appears in `select * from users;`
(Phase 3); the sign-in response carries a `token` cookie; the 200 responses carry
`x-arcjet-mode: LIVE` and `x-arcjet-rule: ALLOW`.

**Security finding to decide on, not a bug in the tests:** `GET /api/users` needs no
authentication, so anyone can list every e-mail and role. It is protected only by Arcjet
(bot rule + 5/min). Add an admin guard before you deploy.

## Phase 6 — security acceptance (the part that must be strict)

```bash
npm run arcjet:verify                       # MODE / RATE / BOT verdicts
bash scripts/arcjet-verify.sh --only mode,bot
bash scripts/arcjet-verify.sh --recover     # then wait out the window and expect 200 again
bash scripts/smoke.sh --only security       # 7 assertions, browser client first, denials last
```

**Pass:** `✔ Arcjet is live: decisions arrive, the bucket denies, unknown bots get 403.` exit 0.
The `--only security` run must show `/health` 200, a browser client 200 **with** the
`x-arcjet-mode` header, and `Scrapy`, `HTTPie`, `curl`, `python-requests` all denied.

Prove the rate limit with a tiny bucket instead of hammering 120 times:

```bash
ARCJET_GUEST_LIMIT=3 ARCJET_BURST_MAX=2 docker compose \
  up -d --no-deps --force-recreate app
for i in $(seq 1 6); do http --print=m GET :3000/api User-Agent:"$UA" | tail -1; done
# expect 200/200/200 then 429 Too Many Requests
http --print=h GET :3000/api User-Agent:"$UA" | grep -iE 'retry-after|ratelimit-|x-arcjet'
docker compose up -d --no-deps --force-recreate app   # restore
```

Prove the bot rule, then the shield (SQL-injection-shaped query):

```bash
http --print=hb GET :3000/api User-Agent:"AhrefsBot/7.0 (http://ahrefs.com/robot/)"   # → 403
http --print=hb GET ":3000/api?id=1%27%20OR%20%271%27=%271" User-Agent:"$UA"          # → 403 or 200, see below
docker compose logs app | grep -iE 'Arcjet denied|Arcjet errored' | tail -20
```

`shield` blocking a given payload is Arcjet's decision, not the app's: if it returns 200 the
payload simply did not match a shield signature. Do not treat that as "protection off" — the
bot and rate probes above are the deterministic ones.

Lockout after a denial is expected (cached per client fingerprint, one shared Docker IP):

```bash
docker compose restart app     # clears the in-process cache
npm run arcjet:bots -- scrapy postman monitor insomnia    # find a catalogue id
```

Fail-closed behaviour (an unreachable/invalid key must not silently pass in production):

```bash
ARCJET_FAIL_CLOSED=true ARCJET_KEY=key_us_invalid \
  docker compose up -d --no-deps --force-recreate app
http --print=hb GET :3000/api User-Agent:"$UA"    # → 503 Security Service Unavailable
```

## Phase 7 — production shape (no Neon Local, injected secrets)

```bash
bash scripts/prod.sh build
bash scripts/prod.sh status
bash scripts/prod.sh health

# it must REFUSE to boot without secrets:
docker run --rm -e NODE_ENV=production -e PORT=3000 acquisitions-app:latest node src/index.js
# expect: missing required environment variable(s): DATABASE_URL, JWT_SECRET, ARCJET_KEY  → exit 1

# boot check with your real Neon Cloud URL (read-only, no traffic):
docker run --rm -e NODE_ENV=production -e PORT=3000 \
  -e DATABASE_URL="$DATABASE_URL" -e JWT_SECRET="$JWT_SECRET" -e ARCJET_KEY="$ARCJET_KEY" \
  -e AUTO_MIGRATE=false -p 3000:3000 -d --name acq-prod-test acquisitions-app:latest
sleep 4 && http GET localhost:3000/health && docker logs acq-prod-test | grep -a '\[db\]\|\[arcjet\]'
docker rm -f acq-prod-test

bash scripts/prod.sh migrate      # drizzle migrations over the serverless HTTP endpoint
bash scripts/prod.sh down
```

**Pass:** the keyless container fails fast (that is `src/config/env.js` doing its job); the
secret-injected one prints `[db] NODE_ENV=production → Neon Cloud (…)` and `[arcjet] …
failClosed=true`, `/health` answers 200, and no `.env` file is baked into the image.

## Phase 8 — data survival (optional, and the one currently failing)

```bash
created=$(http POST :3000/api/auth/sign-up User-Agent:"$UA" name=Persist email=persist$(date +%s)@example.com password=Passw0rd!23456 | jq -r .user.id 2>/dev/null)
docker compose stop && docker compose up -d
http GET :3000/api/users User-Agent:"$UA" | grep -c persist      # 0 today → the branch was deleted
```

To make it survive, two edits (config only, no application code):

```ini
# .env.development
DELETE_BRANCH=false
```

```yaml
# docker-compose.dev.yml → services.neon-local
    volumes:
      - ./.neon_local:/tmp/.neon_local
      - ./.git/HEAD:/tmp/.git/HEAD:ro,consistent
```

`docker-compose.yml` already ships that block commented out at lines 77-80. Without the volume
the container forgets which branch belonged to your git branch and creates a new one, even with
`DELETE_BRANCH=false`.

## Phase 9 — teardown

```bash
bash scripts/dev.sh status
bash scripts/dev.sh logs app
bash scripts/dev.sh down        # stop + keep (see the branch caveat)
bash scripts/dev.sh clean       # down -v + remove the built image
# available: up | down | status | logs | migrate | generate | psql | shell | clean
docker system df                # build-cache weight
```

## Sign-off table

| # | phase | command | expected |
| --- | --- | --- | --- |
| 1 | policy defaults | `npm run arcjet:selftest` | 26 PASS, exit 0 |
| 2 | stack up | `docker compose ps` | both services `(healthy)` |
| 3 | boot policy | `logs app \| grep '\[arcjet\]'` | `bots=2 limits=guest:5/min,…` + no WARNING |
| 4 | functional | `npm run test:smoke` (widened bucket) | 17 passed / 0 failed |
| 5 | auth flow | Phase 5 statuses | 201 → 409 → 400 → 401 → 200 + cookie |
| 6 | enforcement | `npm run arcjet:verify` | all green with your key |
| 7 | rate limit | `ARCJET_GUEST_LIMIT=3` + 6 requests | three 200 then **429** + `Retry-After` |
| 8 | bot rule | Scrapy / AhrefsBot probes | **403** |
| 9 | prod boot | keyless `docker run` | exits 1 listing the missing vars |
| 10 | data survival | Phase 8 | currently **fails** until `DELETE_BRANCH=false` + volumes |
