import aj, { failClosed, mode, rateLimits } from '#config/arjet.js';
import { slidingWindow } from '@arcjet/node';
import logger from '#config/logger.js';

/**
 * Arcjet request protection — enforcement mode defaults to LIVE (see
 * src/config/arjet.js). Things this middleware deliberately does NOT do:
 *
 *   • guard /health → registered before it in src/app.js, so container probes
 *     never spend the guest bucket or create a cached block;
 *   • return 500 when Arcjet itself fails → a security-layer outage must not take
 *     the API down; it is logged as an error and the request continues.
 *
 * Because a DENY is cached per client IP, a denied client keeps being denied for
 * the rule TTL. If you ever lock yourself out locally, `docker compose restart app`
 * clears the in-process cache; the durable fix is to allow your client:
 *   ARCJET_ALLOW_BOTS=HTTPIE,CURL,POSTMAN  (npm run arcjet:bots -- <name> to search)
 *   Leaving ARCJET_ALLOW_BOTS empty is the original b7c42a8 policy: HTTPie, curl and
 *   Scrapy all get 403. Allow-listing a tool is then a documented choice, not a default.
 */
const securityMiddleware = async (req, res, next) => {
  if (!aj) return next();

  // req.user is not populated by any guard yet, so local traffic is "guest".
  const role = ['admin', 'user'].includes(req.user?.role) ? req.user.role : 'guest';
  const limit = rateLimits[role];
  const message = `${role === 'admin' ? 'Admin' : role === 'user' ? 'User' : 'Guest'} request limit exceeded (${limit} per minute). Slow down`;

  try {
    const decision = await aj
      .withRule(slidingWindow({ mode, interval: '1m', max: limit, name: `${role}-rate-limit` }))
      .protect(req);

    const context = {
      role,
      ip: req.ip,
      userAgent: req.get('User-Agent'),
      path: req.path,
      method: req.method,
      reason: decision.reason?.type,
    };

    if (decision.isErrored()) {
      // Arcjet could not reach its service (or the key is invalid). Bot detection
      // still runs locally in the SDK, but rate-limit decisions come from the API,
      // so an error means "unverified" — decide what that is worth to you:
      //   ARCJET_FAIL_CLOSED=true  → 503, security first (default in production)
      //   ARCJET_FAIL_CLOSED=false → allow, availability first (default elsewhere)
      logger.error(`Arcjet errored — ${failClosed ? 'blocking' : 'allowing'} request`, context);
      if (failClosed) {
        return res.status(503).json({
          error: 'Security Service Unavailable',
          message: 'Request could not be verified, retry shortly',
        });
      }
      return next();
    }

    // Which rule fired is visible to the client and in the logs, so a 403/429 is
    // never a mystery — that is the whole point of keeping LIVE mode on.
    res.set('X-Arcjet-Mode', mode);
    res.set('X-Arcjet-Rule', decision.reason?.type || 'ALLOW');

    if (decision.isDenied()) {
      logger.warn('Arcjet denied request', context);

      if (decision.reason.isRateLimit()) {
        const { reset, remaining } = decision.reason;
        res.set('Retry-After', String(reset ?? decision.ttl ?? 60));
        res.set('RateLimit-Limit', String(limit));
        res.set('RateLimit-Remaining', String(remaining ?? 0));
        return res.status(429).json({ error: 'Too Many Requests', message, limit, window: '1m' });
      }
      if (decision.reason.isBot()) {
        res.set('Retry-After', String(decision.ttl || 60));
        return res.status(403).json({
          error: 'Forbidden',
          message: 'Automated request are not allowed',
          hint: 'This client is not in ARCJET_ALLOW_BOTS (npm run arcjet:bots -- <name>)',
        });
      }
      if (decision.reason.isShield()) {
        return res
          .status(403)
          .json({ error: 'Forbidden', message: 'Request blocked by security policy' });
      }
      return res.status(403).json({ error: 'Forbidden', message: 'Request blocked' });
    }

    return next();
  } catch (e) {
    logger.error('Arcjet middleware error', e);
    return next();
  }
};

export default securityMiddleware;
