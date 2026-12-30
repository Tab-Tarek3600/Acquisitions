import 'dotenv/config';

import { drizzle } from 'drizzle-orm/neon-http';
import { neon, neonConfig } from '@neondatabase/serverless';

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error('DATABASE_URL is required');
}

const parsedUrl = new URL(connectionString);

if (
  process.env.NODE_ENV !== 'production' &&
  ['neon-local', 'localhost', '127.0.0.1'].includes(parsedUrl.hostname)
) {
  neonConfig.fetchEndpoint = (host, port) => `http://${host}:${port}/sql`;
  neonConfig.useSecureWebSocket = false;
  neonConfig.poolQueryViaFetch = true;
}

const sql = neon(connectionString);

const db = drizzle(sql);

export { db, sql };
