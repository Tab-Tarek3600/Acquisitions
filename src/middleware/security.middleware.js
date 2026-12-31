import aj, { mode } from "#config/arjet.js";
import { slidingWindow } from "@arcjet/node";
import logger from "#config/logger.js"

/**
 * Arcjet request protection.
 *
 * NOTE: `/health` is registered *before* this middleware (src/app.js) so the
 * Docker HEALTHCHECK can never be rate-limited or bot-blocked — a container whose
 * own health probe gets 403 would be marked unhealthy and never pass
 * `docker compose up --wait`.
 *
 * Modes: LIVE blocks, DRY_RUN only logs (default outside production). See
 * src/config/arjet.js. With no ARCJET_KEY at all, `aj` is null and requests pass.
 */
const securityMiddleware = async ( req, res, next ) => {
    if (!aj) return next();

    try {
        // req.user is not populated yet (no auth middleware on these routes), so
        // local traffic is always "guest" until an auth guard sets it.
        const role = req.user?.role || 'guest' ;
        let limit ;
        let message ;

        switch(role){
            case 'admin':
                limit = 20
                message = 'Admin request limit exceeded (20 per minute). Slow down'
            break;
            case 'user':
                limit = 10
                message = 'User request limit exceeded (10 per minute). Slow down'
            break;
            case 'guest':
            default:
                limit = 5
                message = 'Guest request limit exceeded (5 per minute). Slow down'
            break;
        }

        const client = aj.withRule(slidingWindow({ mode, interval: "1m", max: limit, name: `${role}-rate-limit`}));
        const decision = await client.protect(req);
        if(decision.isDenied() && decision.reason.isBot()){
            logger.warn('Bot request blocked', {
                ip: req.ip,
                userAgent: req.get('User-Agent'),
                path: req.path
            });
            return res.status(403).json({ error: "Forbidden", message: "Automated request are not allowed"})
        }
        if(decision.isDenied() && decision.reason.isShield()){
            logger.warn('Shield Blocked request', {
                ip: req.ip,
                userAgent: req.get('User-Agent'),
                path: req.path,
                method: req.method
            });
            return res.status(403).json({ error: "Forbidden", message: "Request blocked by security policy"})
        }
        if(decision.isDenied() && decision.reason.isRateLimit()){
            logger.warn('Rate limit exceeded', {
                ip: req.ip,
                userAgent: req.get('User-Agent'),
                path: req.path
            });
            // Role-specific wording (the default branch guarantees `message` is set),
            // which beats a bare "Too many requests" when Docker's NAT makes every
            // host request share one guest bucket.
            return res.status(403).json({ error: "Forbidden", message, limit, window: "1m" })
        }

        next();
    } catch (e) {
        // Never let a security-layer failure turn into a 500 for a valid request:
        // log loudly, continue.
        logger.error("Arcjet middleware error", e);
        next();
    }
}

export default securityMiddleware;
