/**
 * Apply Drizzle migrations with the Neon serverless driver (HTTP), using exactly
 * the same connection logic as the app — so it works both against the Neon Local
 * container (http://neon-local:5432/sql) and Neon Cloud (https://<endpoint>/sql).
 *
 *   npm run db:migrate
 *   node scripts/migrate.js --retries 60
 *
 * Why not `drizzle-kit migrate` here? drizzle-kit has no Postgres client
 * installed in this project (no `pg`/`postgres` dependency), so it falls back to
 * the `@neondatabase/serverless` *Pool* driver, which needs a WebSocket — and
 * Neon Local's proxy only exposes the serverless HTTP `/sql` endpoint.
 * If you prefer `drizzle-kit migrate`, install `pg` and append
 * `?sslmode=no-verify` to DATABASE_URL when targeting the local proxy.
 */
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/neon-http/migrator';
import { db } from '#config/database.js';
import { dbHost, dbName, isNeonLocal, nodeEnv } from '#config/env.js';

const argValue = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (hit) return hit.slice(name.length + 3);
  const idx = process.argv.indexOf(`--${name}`);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
};

const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));
const retries = Math.max(1, Number(argValue('retries', process.env.MIGRATE_RETRIES ?? 1)));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

console.log(`Applying migrations from ${migrationsFolder}`);
console.log(`Target: ${isNeonLocal ? 'Neon Local' : 'Neon Cloud'} — ${dbHost}/${dbName ?? ''} (NODE_ENV=${nodeEnv})`);

for (let attempt = 1; attempt <= retries; attempt++) {
  try {
    await migrate(db, { migrationsFolder });
    console.log('✔ Migrations applied.');
    process.exit(0);
  } catch (err) {
    if (attempt === retries) {
      console.error(`✖ Migration failed after ${retries} attempt(s): ${err.message}`);
      process.exit(1);
    }
    console.warn(`…database not ready (attempt ${attempt}/${retries}): ${err.message}`);
    await sleep(1000);
  }
}
