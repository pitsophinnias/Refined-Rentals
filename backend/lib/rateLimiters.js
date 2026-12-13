/**
 * lib/rateLimiters.js
 *
 * Shared by the handful of public GET endpoints every page load reads —
 * the homepage gallery, the active announcement banner, the health check.
 * These get their own higher, dedicated budget instead of sharing the
 * visitor-IP budget the global limiter (server.js) enforces everywhere
 * else: a normal page load makes several of these calls, and many
 * Lesotho mobile users share one carrier-NAT IP, so a handful of
 * ordinary visitors could otherwise trip the stricter global limit
 * together. The matching routes are also skipped by the global limiter
 * (see server.js) so they aren't counted against both.
 */

const rateLimit = require("express-rate-limit");

const publicReadLimiter = rateLimit({
  windowMs:        15 * 60 * 1000, // 15 minutes
  max:             300,             // 300 requests per window per IP
  standardHeaders: true,
  legacyHeaders:   false,
  message:         { error: "Too many requests, please try again later." },
});

module.exports = { publicReadLimiter };
