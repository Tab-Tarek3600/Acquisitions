import arcjet, { shield, detectBot, slidingWindow } from '@arcjet/node';

const isProduction = process.env.NODE_ENV === 'production';
const key = (process.env.ARCJET_KEY || '').trim();

/**
 * Enforcement mode.
 *   LIVE     → decisions are enforced (403s reach the client)
 *   DRY_RUN  → decisions are computed and logged, but never enforced
 *
 * Production defaults to LIVE, everywhere else to DRY_RUN: while developing you
 * almost always want to see what Arcjet *would* block instead of getting an
 * unexplained 403 on every URL. Two things make 403s common locally:
 *   * `detectBot` classifies HTTPie/curl/Postman as automated clients;
 *   * Docker's NAT makes every host request share one client IP, so the
 *     per-role sliding window (5/min for guests) is consumed by everyone.
 * Set ARCJET_MODE=LIVE in .env.development to test the real behaviour.
 */
let mode = (process.env.ARCJET_MODE || (isProduction ? 'LIVE' : 'DRY_RUN')).toUpperCase();
if (mode !== 'LIVE' && mode !== 'DRY_RUN') {
  console.warn(`[arcjet] ARCJET_MODE="${mode}" is invalid — falling back to DRY_RUN (accepted: LIVE, DRY_RUN)`);
  mode = 'DRY_RUN';
}

if (!key) {
  console.warn('[arcjet] ARCJET_KEY is empty — Arcjet is disabled, requests are not checked.');
}

/**
 * The client is `null` when no key is configured: the middleware then lets the
 * request through instead of failing. `arcjet({ key: "" })` would throw on every
 * request (`"key must be a non-empty string"`), turning the security layer into a
 * 500 generator for anyone who forgot to inject the secret.
 */
const aj = key
  ? arcjet({
    key,
    rules: [
      shield({ mode, description: 'Blocks common attacks such as SQL injection' }),
      detectBot({
        mode,
        allow: ['CATEGORY:SEARCH_ENGINE', 'CATEGORY:PREVIEW'],
      }),
      // Coarse burst protection; the per-role window lives in the middleware.
      slidingWindow({ mode, interval: '2s', max: 5 }),
    ],
  })
  : null;

export { aj, mode, key as arcjetKey };
export default aj;
