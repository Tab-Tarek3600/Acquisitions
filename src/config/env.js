/**
 * Central environment loading + validation.
 *
 * Everything the container image needs to know about the outside world is read
 * here, once, before any other module touches `process.env`:
 *
 *   1. `.env.<NODE_ENV>` is loaded first, then `.env` (dotenv never overrides a
 *      variable that is already set, so real environment variables — injected by
 *      Docker Compose `env_file`/`environment`, or by a platform's secret
 *      manager — always win over files baked into the image).
 *   2. Required variables are validated. In production a missing secret is a
 *      boot failure, not a silent fallback.
 *   3. Whether we talk to **Neon Local** (the Docker proxy) or **Neon Cloud**
 *      is derived from `DATABASE_URL` + `NODE_ENV` and exported as `isNeonLocal`.
 *
 * Nothing here is hardcoded per environment: `DATABASE_URL` is the single
 * switch that turns the same image into a dev or a prod app.
 */
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { config as loadDotenv } from 'dotenv';

const warn = (message) => console.warn(`\x1b[33m[env] ${message}\x1b[0m`);

/* -------------------------------------------------------------------------- */
/* 1. Environment files                                                        */
/* -------------------------------------------------------------------------- */

const nodeEnv = process.env.NODE_ENV || 'development';
const isProduction = nodeEnv === 'production';

const root = process.cwd();

// `.env.development` / `.env.production` (whichever matches NODE_ENV) first,
// then the generic `.env`. Already-set variables are never overridden.
for (const file of [`.env.${nodeEnv}`, '.env']) {
  const filePath = path.join(root, file);
  if (existsSync(filePath)) {
    loadDotenv({ path: filePath, quiet: true });
  }
}

/* -------------------------------------------------------------------------- */
/* 2. Validation                                                               */
/* -------------------------------------------------------------------------- */

const requiredVars = ['DATABASE_URL'];
if (isProduction) {
  // A production instance without the WAF key or with the dev JWT secret is not
  // "running", it is exposed. Fail before it ever serves traffic.
  requiredVars.push('JWT_SECRET', 'ARCJET_KEY');
}

const missing = requiredVars.filter((name) => !process.env[name]);
if (missing.length > 0) {
  throw new Error(
    `Missing required environment variable(s): ${missing.join(', ')}.\n` +
      (isProduction
        ? 'In production these must be injected by the platform (Docker Compose ' +
          '`--env-file`, ECS/Railway/Fly secrets, CI/CD) — never committed. ' +
          'ARCJET_KEY is mandatory so the WAF/bot rules stay enforced (src/config/arjet.js).'
        : 'Copy .env.development.example to .env.development and fill in the values ' +
          '(see README, "Development with Neon Local").')
  );
}

/** Parse DATABASE_URL once, with a readable error message. */
function parseDatabaseUrl(value) {
  try {
    return new URL(value);
  } catch {
    throw new Error(
      'DATABASE_URL is not a valid connection string. Expected ' +
        'postgres://<user>:<password>@<host>:<port>/<database>'
    );
  }
}

const databaseUrl = process.env.DATABASE_URL;
const dbUrl = parseDatabaseUrl(databaseUrl);

const dbHost = dbUrl.hostname;
const dbPort = dbUrl.port || '5432';
const dbName = dbUrl.pathname.replace(/^\//, '') || null;

/* -------------------------------------------------------------------------- */
/* 3. Neon Local vs Neon Cloud                                                 */
/* -------------------------------------------------------------------------- */

// Hosts that are treated as "the Neon Local container" when NODE_ENV is not
// production. Override/extend with NEON_LOCAL_HOSTS (comma separated).
const localHosts = new Set(
  (process.env.NEON_LOCAL_HOSTS || 'neon-local,localhost,127.0.0.1,host.docker.internal')
    .split(',')
    .map((host) => host.trim())
    .filter(Boolean)
);

const looksLocal = localHosts.has(dbHost);
const forcedLocal = process.env.NEON_LOCAL === 'true';

// A production container must never route through the Neon Local proxy: the
// proxy only exists inside the dev Compose project and needs a Neon API key.
if (isProduction && (looksLocal || forcedLocal)) {
  throw new Error(
    `NODE_ENV=production but DATABASE_URL points at "${dbHost}", which is a Neon Local ` +
      'proxy host. Production must use the real Neon Cloud endpoint ' +
      '(postgres://...ep-....<region>.aws.neon.tech/<db>?sslmode=require) and must not ' +
      'set NEON_LOCAL=true.'
  );
}

/** True when the Neon serverless driver has to be redirected at the local proxy. */
const isNeonLocal = forcedLocal || (!isProduction && looksLocal);

/* -------------------------------------------------------------------------- */
/* 4. Optional knobs                                                           */
/* -------------------------------------------------------------------------- */

if (!isProduction && !process.env.JWT_SECRET) {
  warn('JWT_SECRET is not set — a throwaway development secret is used. Never do this in production.');
}

// ARCJET_KEY is optional and its behaviour (disabled / DRY_RUN / LIVE) is decided
// in src/config/arjet.js, which logs the relevant notice.

// Winston writes to ./logs; make sure the directory exists before it tries.
mkdirSync(path.join(root, 'logs'), { recursive: true });

/**
 * Should the container apply Drizzle migrations on boot?
 * Explicit `AUTO_MIGRATE=true|false` always wins; otherwise we auto-migrate
 * outside production so a fresh Neon Local branch is ready to use.
 */
const autoMigrate =
  process.env.AUTO_MIGRATE === undefined
    ? !isProduction
    : ['1', 'true', 'yes', 'on'].includes(String(process.env.AUTO_MIGRATE).toLowerCase());

export {
  nodeEnv,
  isProduction,
  databaseUrl,
  dbHost,
  dbPort,
  dbName,
  isNeonLocal,
  autoMigrate,
  warn,
};

export default {
  nodeEnv,
  isProduction,
  databaseUrl,
  dbHost,
  dbPort,
  dbName,
  isNeonLocal,
  autoMigrate,
};
