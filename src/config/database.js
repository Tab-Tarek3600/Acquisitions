import { drizzle } from 'drizzle-orm/neon-http';
import { neon, neonConfig } from '@neondatabase/serverless';

import { databaseUrl, dbHost, dbPort, dbName, isNeonLocal, nodeEnv } from '#config/env.js';

/**
 * One code path for both environments — see `src/config/env.js`.
 *
 * Development (Neon Local container):
 *   DATABASE_URL = postgres://neon:npg@neon-local:5432/neondb
 *   The serverless driver would normally POST to https://<host>/sql. Neon Local
 *   serves the same HTTP contract on plain http://, so we redirect the endpoint
 *   at the local proxy (https://neon.com/docs/local/neon-local).
 *
 * Production (Neon Cloud):
 *   DATABASE_URL = postgres://<user>:<pass>@ep-xxx.<region>.aws.neon.tech/neondb?sslmode=require
 *   No neonConfig overrides: the driver keeps its default
 *   https://<host>/sql endpoint and talks to Neon Cloud directly over HTTPS.
 */
if (isNeonLocal) {
  neonConfig.fetchEndpoint = (host, port) => `http://${host}:${port}/sql`;
  neonConfig.useSecureWebSocket = false;
  neonConfig.poolQueryViaFetch = true;
}

const sql = neon(databaseUrl);
const db = drizzle(sql);

const target = isNeonLocal
  ? `Neon Local proxy http://${dbHost}:${dbPort}/sql (${dbName ?? 'default database'})`
  : `Neon Cloud https://${dbHost}/sql (${dbName ?? 'default database'})`;
console.log(`\x1b[36m[db]\x1b[0m NODE_ENV=${nodeEnv} → ${target}`);

export { db, sql };