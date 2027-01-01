/**
 * Scripted stand-in for `src/config/arjet.js`.
 *
 * Loaded only by `npm run arcjet:selftest` (see loader.mjs), which redirects the
 * `#config/arjet.js` specifier to this file. It lets the security middleware be
 * exercised against every decision type — including the ones a live ARCJET_KEY is
 * needed to produce from the real service — so the HTTP mapping (429 / 403 / 503 /
 * pass-through) is verifiable offline and in CI.
 *
 *   SCRIPT="ALLOW,RATE_LIMIT,BOT,SHIELD,ERROR"  the decision returned, one per request
 *   FAKE_FAIL_CLOSED=true                       pretend production's fail-closed policy
 */
export const mode = process.env.FAKE_MODE || 'LIVE';
export const failClosed = ['1', 'true', 'yes', 'on'].includes(
  String(process.env.FAKE_FAIL_CLOSED ?? '').toLowerCase()
);
export const key = 'key_selftest';

// Mirrors src/config/arjet.js's strict defaults so the middleware's RateLimit-Limit
// header can be asserted against the same number production uses.
export const defaultLimits = { guest: 5, user: 10, admin: 20, burst: 5 };
export const rateLimits = { guest: 5, user: 10, admin: 20 };
export const burst = { interval: '2s', max: 5 };
export const botAllow = ['CURL', 'WGET', 'HTTPIE'];
export const relaxedLimits = () => [];

const shape = type => ({
  type,
  isRateLimit: () => type === 'RATE_LIMIT',
  isBot: () => type === 'BOT',
  isShield: () => type === 'SHIELD',
  ...(type === 'RATE_LIMIT' ? { remaining: 0, reset: 42 } : {}),
});

let queue = ['ALLOW'];
let index = 0;

/** Refill the scripted decisions and rewind (called by run.mjs per scenario). */
export const script = types => {
  queue = String(types)
    .split(',')
    .map(t => t.trim().toUpperCase());
  index = 0;
};

const client = {
  withRule: () => client,
  async protect() {
    const type = queue[Math.min(index, queue.length - 1)] || 'ALLOW';
    index += 1;
    const denied = type === 'RATE_LIMIT' || type === 'BOT' || type === 'SHIELD';
    return {
      type,
      id: 'selftest',
      ttl: 60,
      isAllowed: () => !denied && type !== 'ERROR',
      isDenied: () => denied,
      isErrored: () => type === 'ERROR',
      reason: shape(type),
    };
  },
};

export default client;
