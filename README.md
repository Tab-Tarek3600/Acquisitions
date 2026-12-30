# Acquisitions API — Docker + Neon

Express 5 API backed by Neon Postgres (`@neondatabase/serverless` + Drizzle `neon-http`).

- **Development:** `docker-compose.yml` / `docker-compose.dev.yml` run the app together with [Neon Local](https://neon.com/docs/local/neon-local). On start, Neon Local creates an ephemeral branch from `PARENT_BRANCH_ID` and deletes it on stop.
- **Production:** `docker-compose.prod.yml` runs the app only, connecting directly to the Neon Cloud serverless database over HTTPS. No Neon Local proxy.

## How `DATABASE_URL` switches between dev and prod

`src/config/database.js` reads `DATABASE_URL` from the environment:

| Environment | `DATABASE_URL` | `NODE_ENV` | Driver endpoint |
| --- | --- | --- | --- |
| Development (`docker-compose.yml`, `docker-compose.dev.yml`) | `postgres://neon:npg@neon-local:5432/neondb` (from `.env.development`) | `development` | Rewrites `neonConfig.fetchEndpoint` to `http://neon-local:5432/sql` |
| Production (`docker-compose.prod.yml`) | `postgres://<user>:<pass>@<project>.neon.tech/<db>?sslmode=require` (injected) | `production` | Default Neon Cloud HTTPS `/sql` endpoint |

The same Docker image works in both environments: only `NODE_ENV` and `DATABASE_URL` change.

## Environment files

`.env`, `.env.development`, and `.env.production` are gitignored — only `.env.exemple` is tracked.

```bash
cp .env.exemple .env.development
cp .env.exemple .env.production
cp .env.exemple .env
```

Fill in the values:

- **`.env`** — read by Docker Compose for variable interpolation (required by Neon Local: `NEON_API_KEY`, `NEON_PROJECT_ID`, optional `PARENT_BRANCH_ID`, plus `ARCJET_KEY` / `JWT_SECRET` for local runs).
- **`.env.development`** — passed to the dev app container (`env_file`), with `DATABASE_URL` pointing to `neon-local:5432`.
- **`.env.production`** — passed to the production app container (`env_file`) with non-secret defaults; secrets are injected at deploy time.

| Variable | Development | Production |
| --- | --- | --- |
| `NODE_ENV` | `development` | `production` |
| `PORT` | `3000` | `3000` |
| `LOG_LEVEL` | `info` | `info` |
| `DATABASE_URL` | `.env.development` → `postgres://neon:npg@neon-local:5432/neondb` | Injected → Neon Cloud |
| `NEON_API_KEY`, `NEON_PROJECT_ID`, `PARENT_BRANCH_ID` | Neon Local (in `.env`) | Not used |
| `JWT_SECRET`, `ARCJET_KEY` | Optional locally (`.env` / `.env.development`) | Injected from secrets |

`DELETE_BRANCH=true` is set in the compose files so ephemeral branches are cleaned up when the containers stop.

## Development with Neon Local

### Prerequisites

- Docker and Docker Compose
- A Neon project and an API key with permission to create/delete branches

Start the app + Neon Local proxy (hot reload with bind-mounted `src`):

```bash
docker compose -f docker-compose.dev.yml up --build
```

Or run the same stack without bind mounts:

```bash
docker compose up --build
```

The app is available at `http://localhost:3000/health`. Neon Local exposes `localhost:5432`, so you can also connect a local DB client using `postgres://neon:npg@localhost:5432/neondb`.

Each start creates a fresh ephemeral branch from `PARENT_BRANCH_ID` (or the project's default branch) and deletes it when the container stops.

### Run migrations in development

`drizzle-kit` is installed in the `dev` target of the Dockerfile:

```bash
docker compose -f docker-compose.dev.yml exec app npm run db:migrate
```

`drizzle-kit` connects over TCP rather than the serverless HTTP endpoint; if it rejects Neon Local's self-signed certificate, run the migration with `?sslmode=no-verify` on `DATABASE_URL` inside the dev container only.

### Stop and clean up the ephemeral branch

```bash
docker compose -f docker-compose.dev.yml down
```

## Production with Neon Cloud

`docker-compose.prod.yml` is standalone — do **not** combine it with `docker-compose.yml`, which starts Neon Local.

`.env.production` holds the production defaults (`NODE_ENV=production`, `PORT`, `LOG_LEVEL`) and empty `DATABASE_URL`, `JWT_SECRET`, `ARCJET_KEY`. Compose fails fast if `DATABASE_URL` or `JWT_SECRET` is not injected.

```bash
export DATABASE_URL='postgres://USER:PASSWORD@ep-example.us-east-2.aws.neon.tech/neondb?sslmode=require'
export ARCJET_KEY='...'
export JWT_SECRET='...'

docker compose -f docker-compose.prod.yml up --build -d
```

In CI/CD, inject `DATABASE_URL`, `ARCJET_KEY`, and `JWT_SECRET` from your secret manager (or pass `--env-file <secrets-file>`).

Apply migrations against the production branch before starting the app:

```bash
docker compose -f docker-compose.prod.yml --profile migrate run --rm migrate
```

Run `npm run db:migrate` once per new branch to create the `users` table from `drizzle/0000_fine_boomer.sql`.
