import type { NextFunction, Request, Response } from 'express';
import type { ApiResponse } from '../types/common';

interface RateBucket {
  count: number;
  resetAt: number;
}

export function createRateLimiter(options: {
  name: string;
  windowMs: number;
  maxRequests: number;
  keyPrefix?: string;
}) {
  const buckets = new Map<string, RateBucket>();

  // Periodically prune expired buckets to keep memory bounded
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of buckets.entries()) {
      if (bucket.resetAt <= now) {
        buckets.delete(key);
      }
    }
  }, Math.max(30_000, options.windowMs));
  cleanupTimer.unref();

  return (req: Request, res: Response<ApiResponse>, next: NextFunction) => {
    if (process.env.NODE_ENV === 'test') {
      next();
      return;
    }

    const clientIp =
      req.ip ||
      req.headers['x-forwarded-for']?.toString().split(',')[0]?.trim() ||
      req.socket.remoteAddress ||
      'unknown';

    const key = `${options.keyPrefix ?? options.name}:${clientIp}`;
    const now = Date.now();
    let bucket = buckets.get(key);

    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + options.windowMs };
      buckets.set(key, bucket);
    }

    bucket.count += 1;
    const remaining = Math.max(0, options.maxRequests - bucket.count);
    const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));

    res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(remaining));

    if (bucket.count > options.maxRequests) {
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        success: false,
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: `Too many requests on ${options.name}. Please retry in ${retryAfterSec}s.`,
        },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    next();
  };
}
