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
 *   • allow-list the development tools you actually use (`ARCJET_ALLOW_BOTS`,
 *     defaulted to common CLI/API clients when NODE_ENV !== production);
 *   • give development a bigger rate-limit bucket (`ARCJET_*_LIMIT`) so a smoke
 *     test does not exhaust the production quota;
 *   • never count the container health probe (see src/app.js).
 * Production keeps the strict defaults unless you override them explicitly.
 */

const isProduction = process.env.NODE_ENV === 'production';
const key = (process.env.ARCJET_KEY || '').trim();

const list = (value) =>
  value
    .split(',')
    .map((entry) => entry.trim().toUpperCase())
    .filter(Boolean);

/** Bots allowed in every environment. Extend with ARCJET_BASE_ALLOW_BOTS. */
const baseAllow = list(
  process.env.ARCJET_BASE_ALLOW_BOTS || 'CATEGORY:SEARCH_ENGINE,CATEGORY:PREVIEW'
);

/**
 * Extra identities allowed *outside production only*: the CLI/API clients
 * developers test with. They are named bot catalogue entries, so a scraper or a
 * credential stuffer (which does not present one of these signatures) is still
 * denied. Set ARCJET_ALLOW_BOTS="" to opt out, or list your own ids.
 */
const devToolAllow = list(
  process.env.ARCJET_ALLOW_BOTS ??
    'CURL,WGET,HTTPIE,POSTMAN,PYTHON_REQUESTS,JAVASCRIPT_AXIOS,JAVASCRIPT_NODE_FETCH'
);

export const botAllow = [...new Set([...baseAllow, ...(isProduction ? [] : devToolAllow)])];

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
 * Production keeps the original 5/10/20 unless overridden; development gets a
 * headroom that makes end-to-end tests usable while the rule still applies.
 */
const num = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export const rateLimits = {
  guest: num(process.env.ARCJET_GUEST_LIMIT, isProduction ? 5 : 120),
  user: num(process.env.ARCJET_USER_LIMIT, isProduction ? 10 : 300),
  admin: num(process.env.ARCJET_ADMIN_LIMIT, isProduction ? 20 : 600),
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
  max: num(process.env.ARCJET_BURST_MAX, isProduction ? 5 : 30),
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
      shield({ mode, description: 'Blocks common attacks such as SQL injection' }),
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

export { aj, mode, key as arcjetKey };
export default aj;
