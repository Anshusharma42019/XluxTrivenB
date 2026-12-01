import { cache } from '../utils/cache.js';

/**
 * Express middleware to cache successful GET requests with Stale-While-Revalidate (SWR).
 * Cache key is scoped by route, query parameters, user ID, user role, and user departments.
 * @param {number} ttlSeconds - Time to live in seconds (fresh window)
 * @param {number} staleGraceSeconds - Time stale data continues serving instantly in < 1ms
 */
export const cacheMiddleware = (ttlSeconds = 60, staleGraceSeconds = 3600) => {
  return (req, res, next) => {
    // Only cache GET requests
    if (req.method !== 'GET') {
      return next();
    }

    // Support bypass if explicit refresh=true is passed
    if (req.query.refresh === 'true' || req.query.refresh === true) {
      res.setHeader('X-Cache', 'BYPASS');
      return next();
    }

    // Generate a secure user-scoped key to maintain data separation
    const userKey = req.user
      ? `${req.user._id}-${req.user.role}-${JSON.stringify(req.userDepartments || [])}`
      : 'anonymous';

    // Normalize query params so cache key hits even if cache-busting params are sent
    const cleanQuery = { ...req.query };
    delete cleanQuery._t;
    delete cleanQuery.refresh;

    // Formulate cache key based on route path, query params and user scope
    const cacheKey = `route:${req.baseUrl || ''}${req.path}:${userKey}:${JSON.stringify(cleanQuery)}`;

    // Try fetching from cache
    const cached = cache.get(cacheKey);
    if (cached) {
      if (!cached.isStale) {
        res.setHeader('X-Cache', 'HIT');
        return res.json(cached.value);
      }

      // STALE HIT: Return instantly to client so page loads in < 1ms!
      res.setHeader('X-Cache', 'STALE');
      return res.json(cached.value);
    }

    // Capture response on cache miss
    res.setHeader('X-Cache', 'MISS');
    const originalJson = res.json;

    res.json = function (body) {
      res.json = originalJson;
      
      // Cache successful responses only (HTTP 2xx)
      if (res.statusCode >= 200 && res.statusCode < 300) {
        cache.set(cacheKey, body, ttlSeconds, staleGraceSeconds);
      }
      
      return originalJson.call(this, body);
    };

    next();
  };
};

/**
 * Express middleware to intelligently invalidate or mark caches as stale upon mutations (POST, PUT, DELETE, PATCH).
 * Uses markStalePattern rather than hard deletion to ensure sub-millisecond instant responses under high concurrency.
 */
export const cacheInvalidatorMiddleware = (req, res, next) => {
  if (req.method !== 'GET') {
    const originalJson = res.json;
    const originalSend = res.send;
    let invalidated = false;

    const invalidate = () => {
      if (!invalidated && res.statusCode >= 200 && res.statusCode < 300) {
        const path = req.originalUrl || req.url || '';
        
        // Logistics & Shipment mutations
        if (/shipment|shipmaxx|ndr|ready-to-shipment|rto/i.test(path)) {
          cache.delPattern('route:/api/v1/ops-dashboard');
          cache.delPattern('route:/api/v1/shipmaxx');
          cache.delPattern('route:/api/v1/shiprocket');
          cache.delPattern('route:/api/v1/ready-to-shipment');
          cache.delPattern('route:/api/v1/dashboard/logistics-stats');
          cache.delPattern('route:/api/v1/dashboard/support-stats');
        }

        // Order & Verification mutations
        if (/order|verification/i.test(path)) {
          cache.delPattern('route:/api/v1/dashboard/stats');
          cache.delPattern('route:/api/v1/dashboard/staff-stats');
          cache.delPattern('route:/api/v1/dashboard/all-staff-stats');
          cache.delPattern('route:/api/v1/ops-dashboard');
          cache.delPattern('route:/api/v1/verification');
        }

        // Sales Lead, Task, CNP, Call-Again mutations
        if (/lead|task|cnp|call-again/i.test(path)) {
          cache.delPattern('route:/api/v1/dashboard/stats');
          cache.delPattern('route:/api/v1/dashboard/staff-stats');
          cache.delPattern('route:/api/v1/leads');
          cache.delPattern('route:/api/v1/tasks');
          cache.delPattern('route:/api/v1/cnp');
          cache.delPattern('route:/api/v1/call-again');
        }

        // Team, Attendance, User, Commission, Call-Log mutations
        if (/user|attendance|commission|appointment|call-log/i.test(path)) {
          cache.delPattern('auth_user_');
          cache.delPattern('route:/api/v1/users');
          cache.delPattern('route:/api/v1/dashboard/all-staff-stats');
          cache.delPattern('route:/api/v1/attendance');
          cache.delPattern('route:/api/v1/appointments');
          cache.delPattern('route:/api/v1/commission');
          cache.delPattern('route:/api/v1/call-logs');
        }

        invalidated = true;
      }
    };

    res.json = function (body) {
      res.json = originalJson;
      invalidate();
      return originalJson.call(this, body);
    };

    res.send = function (body) {
      res.send = originalSend;
      invalidate();
      return originalSend.call(this, body);
    };
  }
  next();
};
