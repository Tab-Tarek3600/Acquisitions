/**
 * Offline regression test for the Arcjet middleware mapping.
 *
 *   npm run arcjet:selftest
 *
 * Boots src/middleware/security.middleware.js against the scripted fake in
 * scripts/arcjet-selftest/fake-arcjet.mjs (loader.mjs redirects the
 * `#config/arjet.js` specifier) and asserts what each Arcjet decision becomes over
 * HTTP: 429 + Retry-After for a rate limit, 403 for bot/shield, pass-through or 503
 * for an undeusable client.
 *
 * Scope: this proves OUR translation layer, not Arcjet's counting — the counting is
 * the live service, which is what `npm run arcjet:verify` checks with a real key.
 * No ARCJET_KEY, no network and no database are needed, so it is safe in CI.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const failClosedRun = process.env.FAKE_FAIL_CLOSED === 'true';

// Silence the console transport before the middleware pulls in #config/logger.js.
process.env.LOG_TO_STDOUT = 'false';

const { default: aj, script } = await import('#config/arjet.js');
const { default: securityMiddleware } =
  await import('../../src/middleware/security.middleware.js');
const express = (await import('express')).default;

let failed = 0;
const check = (label, got, want) => {
  const good = String(got) === String(want);
  if (!good) failed += 1;
  console.log(
    `  ${good ? '\x1b[32mPASS\x1b[0m' : '\x1b[31mFAIL\x1b[0m'}  ${label}` +
      (good ? ` → ${got}` : ` → got ${got}, want ${want}`)
  );
};

const app = express();
app.get('/health', (req, res) => res.json({ status: 'OK' })); // registered before the middleware
app.use(securityMiddleware);
app.get('/api', (req, res) =>
  res.json({ message: 'Acquisition API is running!' })
);
const server = app.listen(0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const fire = async (types, path = '/api', ua = 'Mozilla/5.0 (selftest)') => {
  script(types);
  const out = [];
  for (let i = 0; i < types.split(',').length; i += 1) {
    const res = await fetch(base + path, { headers: { 'User-Agent': ua } });
    out.push({
      status: res.status,
      rule: res.headers.get('x-arcjet-rule'),
      retry: res.headers.get('retry-after'),
      limit: res.headers.get('ratelimit-limit'),
      body: await res.text(),
    });
  }
  return out;
};

if (failClosedRun) {
  // Second process: ARCJET_FAIL_CLOSED=true, i.e. the production posture.
  console.log('\n\x1b[36mfail-closed policy (production default)\x1b[0m');
  const r = await fire('ALLOW,ERROR,ALLOW');
  check('allowing decision still passes', r[0].status, 200);
  check('undeusable Arcjet → 503, not a silent pass', r[1].status, 503);
  check(
    'body explains it is the security service',
    /Security Service Unavailable/.test(r[1].body),
    true
  );
} else {
  console.log(
    '\x1b[36mArcjet middleware self-test\x1b[0m  (no key, no network, no DB needed)'
  );
  check('fake client is wired in', typeof aj?.protect, 'function');

  console.log('\n\x1b[36mrate limit → 429 (not 403)\x1b[0m');
  const rl = await fire('ALLOW,ALLOW,RATE_LIMIT,RATE_LIMIT,ALLOW');
  check('request 1 passes', rl[0].status, 200);
  check('rate-limited request → 429', rl[2].status, 429);
  check('rule reported to the client', rl[2].rule, 'RATE_LIMIT');
  check('Retry-After header exposed', rl[2].retry, '42');
  check('RateLimit-Limit header exposed', rl[2].limit, '5');
  check(
    'body is the rate-limit error',
    /Too Many Requests/.test(rl[2].body),
    true
  );
  check('window refills → 200 again', rl[4].status, 200);

  console.log('\n\x1b[36mbot / shield → 403\x1b[0m');
  const denied = await fire('ALLOW,BOT,SHIELD');
  check('bot → 403', denied[1].status, 403);
  check('bot rule reported', denied[1].rule, 'BOT');
  check(
    'bot answer is not 429 (that would hide the real reason)',
    denied[1].status !== 429,
    true
  );
  check('shield → 403', denied[2].status, 403);
  check('shield rule reported', denied[2].rule, 'SHIELD');

  console.log('\n\x1b[36mallow path stays clean\x1b[0m');
  const ok10 = await fire(Array(10).fill('ALLOW').join(','));
  check(
    '10 allowed requests all 200',
    ok10.every(r => r.status === 200),
    true
  );
  check('x-arcjet-rule: ALLOW present', ok10[0].rule, 'ALLOW');

  console.log('\n\x1b[36m/health is registered before the middleware\x1b[0m');
  const health = await fire('RATE_LIMIT', '/health');
  check('health probe never spends the bucket', health[0].status, 200);

  console.log('\n\x1b[36mfail-open policy (development default)\x1b[0m');
  const err = await fire('ALLOW,ERROR,ALLOW');
  check('errored decision passes through in dev', err[1].status, 200);

  console.log(
    '\n\x1b[36mproduction posture (child process, ARCJET_FAIL_CLOSED=true)\x1b[0m'
  );
  // the hook comes from the CLI, so it must be repeated for the child
  const child = spawnSync(
    process.execPath,
    [
      '--import',
      fileURLToPath(new URL('./register.mjs', import.meta.url)),
      fileURLToPath(import.meta.url),
    ],
    {
      env: { ...process.env, FAKE_FAIL_CLOSED: 'true' },
      stdio: 'inherit',
    }
  );
  check('child scenario exit status', child.status, 0);
}

server.close();
if (!failClosedRun) {
  console.log('');
  console.log(
    failed === 0
      ? '\x1b[32m✔ every Arcjet decision maps to the documented HTTP answer\x1b[0m'
      : `\x1b[31m✖ ${failed} assertion(s) failed\x1b[0m`
  );
}
process.exit(failed === 0 ? 0 : 1);
