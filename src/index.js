// #config/env.js must be the first import: it loads + validates the environment
// (and decides Neon Local vs Neon Cloud) before any other module reads
// process.env. ES modules evaluate in declaration order.
import { autoMigrate, isNeonLocal } from '#config/env.js';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/neon-http/migrator';
import { db } from '#config/database.js';

const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));

/**
 * Neon Local creates (and, on `docker compose down`, deletes) an ephemeral
 * branch; branch wake-up can take a few seconds, so retry instead of crashing.
 * Controlled by AUTO_MIGRATE / MIGRATE_RETRIES (see .env.development.example).
 */
const retries = Number(process.env.MIGRATE_RETRIES ?? (isNeonLocal ? 60 : 10));

if (autoMigrate) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await migrate(db, { migrationsFolder });
      console.log(`\x1b[32m[db]\x1b[0m migrations applied (${attempt === 1 ? 'first try' : `attempt ${attempt}`})`);
      break;
    } catch (err) {
      if (attempt === retries) {
        console.error(`\x1b[31m[db]\x1b[0m migrations failed after ${retries} attempts: ${err.message}`);
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
} else {
  console.log('\x1b[36m[db]\x1b[0m AUTO_MIGRATE=false — skipping migrations (run `npm run db:migrate`)');
}

await import('./server.js');
