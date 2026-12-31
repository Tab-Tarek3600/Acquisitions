/**
 * Print the effective environment the container/host would boot with, without
 * starting Express. Handy when a deploy points at the wrong Neon branch:
 *
 *   npm run env:check                       # uses NODE_ENV from the shell
 *   npm run env:check -- --env=development  # pretend to be the dev container
 *   npm run env:check -- --env=production
 *
 * Nothing is revealed except the host/database of DATABASE_URL — never the
 * password.
 */
const argEnv = process.argv.find((a) => a.startsWith('--env='))?.slice('--env='.length);
if (argEnv) process.env.NODE_ENV = argEnv;

const mask = (value = '') => value.replace(/([^:/]+):([^@/]+)@/, '$1:••••@');

try {
  const env = await import('#config/env.js');
  const { databaseUrl, dbHost, dbPort, dbName, isNeonLocal, isProduction, autoMigrate, nodeEnv } = env;

  console.log('──────────────────────────────────────────────');
  console.log(`NODE_ENV            ${nodeEnv}`);
  console.log(`DATABASE_URL        ${mask(databaseUrl)}`);
  console.log(`Database target     ${isNeonLocal ? 'Neon Local (Docker proxy)' : 'Neon Cloud (serverless HTTPS)'}`);
  console.log(`Endpoint rewrite    ${isNeonLocal ? `neonConfig.fetchEndpoint → http://${dbHost}:${dbPort}/sql` : 'none (driver default https://<host>/sql)'}`);
  console.log(`Host / port / db    ${dbHost} : ${dbPort} : ${dbName ?? '(default)'}`);
  console.log(`AUTO_MIGRATE        ${autoMigrate}`);
  console.log(`JWT_SECRET          ${process.env.JWT_SECRET ? 'set' : isProduction ? 'MISSING' : 'unset (dev fallback)'}`);
  console.log(`ARCJET_KEY          ${process.env.ARCJET_KEY ? 'set' : 'unset'}`);
  console.log('──────────────────────────────────────────────');
} catch (err) {
  console.error(`✖ ${err.message}`);
  process.exit(1);
}
