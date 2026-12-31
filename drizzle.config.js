import { existsSync } from 'node:fs';
import path from 'node:path';
import { config as loadDotenv } from 'dotenv';

// Mirror src/config/env.js: `.env.<NODE_ENV>` first, then `.env`. Real
// environment variables (injected by Docker / the platform) always win.
const nodeEnv = process.env.NODE_ENV || 'development';
for (const file of [`.env.${nodeEnv}`, '.env']) {
  const filePath = path.join(process.cwd(), file);
  if (existsSync(filePath)) loadDotenv({ path: filePath, quiet: true });
}

export default {
  schema: './src/models/*.js',
  out: './drizzle',
  dialect: 'postgresql',
  // drizzle-kit connects over raw TCP. This project only installs the Neon
  // serverless (HTTP) driver, so use `npm run db:migrate`
  // (scripts/migrate.js) to apply migrations — it works with both Neon Local and
  // Neon Cloud. If you want `drizzle-kit studio`/`push` instead, install a TCP
  // client (`npm i -D pg`) and run with DRIZZLE_DRIVER=pg, adding
  // `?sslmode=no-verify` to DATABASE_URL when pointing at the Neon Local proxy.
  ...(process.env.DRIZZLE_DRIVER ? { driver: process.env.DRIZZLE_DRIVER } : {}),
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
};
