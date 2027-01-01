import arcjet, { shield, detectBot, slidingWindow } from '@arcjet/node';

/**
 * Arcjet configuration — the WAF stays ON in every environment.
 *
 * Two facts drive the design (both verified against the SDK):
 *
 *  1. A DENY is cached **per client fingerprint, which is derived from the IP**.
 *     One blocked request from a bot-classified User-Agent therefore blocks every
 *     later request that shares that IP — inside Docker that is *your browser,
 *     HTTPie and curl alike*, because the VM NATs them all through one address.
 *     So you cannot "test around" a deny: the right fix is to never generate one
 *     from your own clients, which is exactly what the bot allow-list is for.
 *  2. Arcjet identifies clients by catalog entry (CURL, HTTPIE, POSTMAN,
 *     PYTHON_REQUESTS, CATEGORY:SEARCH_ENGINE, …) — see `npm run arcjet:bots`.
 *
 * So instead of weakening the mode (DRY_RUN) we keep `mode: "LIVE"` and:
 *   • ship the original b7c42a8 policy: rate limits 5/10/20 per minute + 5 per 2s,
 *     detectBot allowing only CATEGORY:SEARCH_ENGINE and CATEGORY:PREVIEW;
 *   • never count the container health probe (see src/app.js);
 *   • report the rate-limit denial as 429 + Retry-After instead of a 403 that
 *     poisons the whole IP (see src/middleware/security.middleware.js) — 403/429
 *     are still returned exactly as v1 denied them, only the status differs;
 *   • let you opt in to your own CLI tools with `ARCJET_ALLOW_BOTS` (empty by
 *     default, and a startup WARNING names them when it is not).
 *
 * Rate limits are IDENTICAL in every environment (see `rateLimits` below). The
 * previous revision quietly doubled-to-twelve-folded them whenever
 * NODE_ENV !== production, so the container enforcing your security was not
 * enforcing the production policy. Widening a bucket is now always an explicit
 * `ARCJET_*_LIMIT` in .env.<mode>, and the startup banner reports it.
 */

const isProduction = process.env.NODE_ENV === 'production';
const key = (process.env.ARCJET_KEY || '').trim();

const list = value =>
  value
    .split(',')
    .map(entry => entry.trim().toUpperCase())
    .filter(Boolean);

/** Bots allowed in every environment. Extend with ARCJET_BASE_ALLOW_BOTS. */
const baseAllow = list(
  process.env.ARCJET_BASE_ALLOW_BOTS ||
    'CATEGORY:SEARCH_ENGINE,CATEGORY:PREVIEW'
);

/**
 * Extra identities to allow, outside production only. **Empty by default.**
 *
 * An earlier revision defaulted this to
 * CURL,WGET,HTTPIE,POSTMAN,PYTHON_REQUESTS,JAVASCRIPT_AXIOS,JAVASCRIPT_NODE_FETCH
 * "for developer convenience", which let through exactly the automated clients
 * your original policy denies. Measured, same key, only the code differs:
 *
 *   b7c42a8 : browser=200  HTTPie=403  curl=403  Scrapy=403
 *
 * That is now the default again, and allowing a tool is a decision you make in
 * .env.<mode>, not something the code assumes:
 *
 *   ARCJET_ALLOW_BOTS=HTTPIE,CURL,POSTMAN    (npm run arcjet:bots -- <name>)
 *
 * Trade-off, unchanged from v1: a DENY is cached per client fingerprint (derived
 * from the IP), so one blocked CLI request can make the browser sharing that IP
 * answer 403 for the TTL. `docker compose restart app` clears it; allow-listing
 * the tool prevents it.
 */
const toolAllow = list(process.env.ARCJET_ALLOW_BOTS || '');

export const botAllow = [
  ...new Set([...baseAllow, ...(isProduction ? [] : toolAllow)]),
];

/** Enforcement mode: LIVE everywhere by default; DRY_RUN is an explicit opt-in. */
let mode = (process.env.ARCJET_MODE || 'LIVE').toUpperCase();
if (mode !== 'LIVE' && mode !== 'DRY_RUN') {
  console.warn(
    `[arcjet] ARCJET_MODE="${mode}" is invalid — falling back to LIVE ` +
      '(accepted values: LIVE, DRY_RUN)'
  );
  mode = 'LIVE';
}

/**
 * Per-role sliding-window limits (requests/minute) plus a coarse burst guard.
 *
 * Defaults are exactly the values from the pre-Docker commit b7c42a8
 * (guest 5/min, user 10/min, admin 20/min, 5 per 2s burst) and they apply in
 * EVERY environment. An earlier revision inflated them to 120/300/600 whenever
 * NODE_ENV !== production, which silently removed the protection that container
 * traffic is supposed to exercise: hammering the API from localhost sailed
 * through and the same image deployed to production behaved nothing like it had
 * been tested. A bucket is now widened only by an explicit ARCJET_*_LIMIT in
 * .env.<mode>, and `relaxedLimits()` below makes that visible in the log.
 */
const num = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export const defaultLimits = { guest: 5, user: 10, admin: 20, burst: 5 };

export const rateLimits = {
  guest: num(process.env.ARCJET_GUEST_LIMIT, defaultLimits.guest),
  user: num(process.env.ARCJET_USER_LIMIT, defaultLimits.user),
  admin: num(process.env.ARCJET_ADMIN_LIMIT, defaultLimits.admin),
};

/**
 * What to do when Arcjet itself cannot decide (API unreachable, bad key).
 * Production defaults to failing CLOSED — an unverifiable request is not a
 * permitted one — because you treat Arcjet as the security layer. Outside
 * production it fails OPEN so local development never depends on the network.
 * Flip with ARCJET_FAIL_CLOSED=true|false; the trade-off is availability:
 * with true, an Arcjet outage turns your API into 503s.
 */
export const failClosed = (() => {
  const raw = process.env.ARCJET_FAIL_CLOSED;
  if (raw !== undefined && raw !== '') {
    return ['1', 'true', 'yes', 'on'].includes(String(raw).toLowerCase());
  }
  return isProduction;
})();

export const burst = {
  interval: process.env.ARCJET_BURST_INTERVAL || '2s',
  max: num(process.env.ARCJET_BURST_MAX, defaultLimits.burst),
};

/**
 * Which buckets are wider than the strict defaults. Surfaced in the log because a
 * relaxed rate limit is invisible from the outside otherwise: the API answers
 * 200 to everything and you conclude the WAF works when it never had to decide.
 */
export const relaxedLimits = () => {
  const diff = [];
  for (const role of ['guest', 'user', 'admin']) {
    if (rateLimits[role] !== defaultLimits[role]) {
      diff.push(
        `${role}:${rateLimits[role]}/min (default ${defaultLimits[role]})`
      );
    }
  }
  if (burst.max !== defaultLimits.burst) {
    diff.push(
      `burst:${burst.max}/${burst.interval} (default ${defaultLimits.burst}/2s)`
    );
  }
  return diff;
};

if (!key) {
  console.warn(
    '\x1b[33m[arcjet] ARCJET_KEY is empty — the security layer cannot run and requests ' +
      'pass unchecked. Set ARCJET_KEY (required when NODE_ENV=production).\x1b[0m'
  );
}

/**
 * `null` when no key is configured: `arcjet({ key: '' })` throws on every request
 * ("key must be a non-empty string"), which would turn the security layer into a
 * 500 generator. The middleware skips protection in that case and logs above.
 */
const aj = key
  ? arcjet({
    key,
    rules: [
      shield({
        mode,
        description: 'Blocks common attacks such as SQL injection',
      }),
      detectBot({ mode, allow: botAllow }),
      slidingWindow({ mode, interval: burst.interval, max: burst.max }),
    ],
  })
  : null;

console.log(
  `\x1b[36m[arcjet]\x1b[0m ${aj ? 'enabled' : 'DISABLED (no ARCJET_KEY)'} mode=${mode} ` +
    `bots=${botAllow.length} limits=guest:${rateLimits.guest}/min,user:${rateLimits.user}/min,` +
    `admin:${rateLimits.admin}/min burst=${burst.max}/${burst.interval} ` +
    (aj ? `failClosed=${failClosed}` : '')
);

const relaxed = relaxedLimits();
if (relaxed.length) {
  console.warn(
    `\x1b[33m[arcjet] WARNING relaxed rate limits: ${relaxed.join(', ')}\x1b[0m\n` +
      '           this environment is NOT enforcing the default policy. Remove the ' +
      'ARCJET_*_LIMIT/ARCJET_BURST_MAX overrides (or restart the container without them) ' +
      'to get the b7c42a8 behaviour back.'
  );
}

if (toolAllow.length) {
  console.warn(
    `\x1b[33m[arcjet] WARNING ${toolAllow.length} automated client(s) are allow-listed ` +
      `in this environment: ${toolAllow.join(', ')}\x1b[0m\n` +
      '           your original policy (b7c42a8) allows only ' +
      `${baseAllow.length} categories. That is your choice, but do not mistake it for ` +
      'the default.'
  );
}

if (mode === 'DRY_RUN') {
  console.warn(
    '\x1b[33m[arcjet] WARNING mode=DRY_RUN — denials are logged but NOT enforced, ' +
      'every client gets a 200. Set ARCJET_MODE=LIVE for real protection.\x1b[0m'
  );
}

if (!aj) {
  console.warn(
    '\x1b[31m[arcjet] WARNING no key — the security layer is OFF: no bot blocking, ' +
      'no rate limiting, no shield.\x1b[0m'
  );
}

export { aj, mode, key as arcjetKey };
export default aj;
