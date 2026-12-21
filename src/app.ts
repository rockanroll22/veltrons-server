import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import {
  INITIAL_BODH_RULE_CONFIG,
  SUPPORTED_NETWORKS,
  type ApiResponse,
} from './types/common';
import { env } from './config/env';
import { isDatabaseConfigured } from './lib/prisma';
import { createRateLimiter } from './middleware/rateLimitMiddleware';
import { adminRouter } from './routes/adminRoutes';
import { authRouter } from './routes/authRoutes';
import { memberRouter } from './routes/memberRoutes';
import { packageRouter } from './routes/packageRoutes';
import { createSuperAdminRouter } from './routes/superAdminRoutes';
import { walletRouter } from './routes/walletRoutes';

export function createApp(options?: { onRulesUpdated?: (version: number) => void }) {
  const app = express();
  app.set('trust proxy', 1);

  const allowedOrigins = env.CORS_ORIGINS.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
      hsts: { maxAge: 31536000, includeSubDomains: true },
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    })
  );
  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(new Error('CORS_ORIGIN_NOT_ALLOWED'));
      },
      credentials: true,
    })
  );
  app.use(express.json({ limit: '1mb' }));

  const globalApiLimiter = createRateLimiter({
    name: 'api',
    windowMs: 60_000,
    maxRequests: 120,
  });
  const authBruteForceLimiter = createRateLimiter({
    name: 'auth-login',
    windowMs: 15 * 60_000,
    maxRequests: 5,
  });
  const financialActionLimiter = createRateLimiter({
    name: 'financial-action',
    windowMs: 60_000,
    maxRequests: 20,
  });

  app.use(env.API_PREFIX, globalApiLimiter);
  app.use(`${env.API_PREFIX}/auth/admin/login`, authBruteForceLimiter);
  app.use(`${env.API_PREFIX}/wallet`, financialActionLimiter);
  app.use(`${env.API_PREFIX}/members/topup`, financialActionLimiter);
  app.use(`${env.API_PREFIX}/members/withdrawals`, financialActionLimiter);

  app.get('/', (_req: Request, res: Response<ApiResponse>) => {
    res.json({
      success: true,
      data: {
        service: 'veltrons-api',
        status: 'ok',
        health: '/health',
        apiPrefix: env.API_PREFIX,
        databaseConfigured: isDatabaseConfigured(),
      },
      meta: { timestamp: new Date().toISOString() },
    });
  });

  app.get('/health', (_req: Request, res: Response<ApiResponse>) => {
    res.json({
      success: true,
      data: {
        service: 'veltrons-api',
        status: 'ok',
        environment: env.NODE_ENV,
        simulationMode: env.REWARD_ENGINE_SIMULATION_MODE,
        databaseConfigured: isDatabaseConfigured(),
      },
      meta: { timestamp: new Date().toISOString() },
    });
  });

  app.get(`${env.API_PREFIX}/health`, (_req: Request, res: Response<ApiResponse>) => {
    res.json({
      success: true,
      data: {
        service: 'veltrons-api',
        version: 'v1',
        status: 'ok',
        mlmStructure: INITIAL_BODH_RULE_CONFIG.mlmStructure,
        supportedNetworks: SUPPORTED_NETWORKS,
      },
      meta: { timestamp: new Date().toISOString() },
    });
  });

  app.use(`${env.API_PREFIX}/auth`, authRouter);
  app.use(`${env.API_PREFIX}/wallet`, walletRouter);
  app.use(`${env.API_PREFIX}/members`, memberRouter);
  app.use(`${env.API_PREFIX}/packages`, packageRouter);
  app.use(`${env.API_PREFIX}/admin`, adminRouter);
  app.use(`${env.API_PREFIX}/super-admin`, createSuperAdminRouter(options?.onRulesUpdated));

  app.use((err: Error, _req: Request, res: Response<ApiResponse>, _next: NextFunction) => {
    res.status(500).json({
      success: false,
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: env.NODE_ENV === 'production' ? 'Unexpected server error' : err.message,
      },
      meta: { timestamp: new Date().toISOString() },
    });
  });

  return app;
}
