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
import { adminRouter } from './routes/adminRoutes';
import { authRouter } from './routes/authRoutes';
import { memberRouter } from './routes/memberRoutes';
import { packageRouter } from './routes/packageRoutes';
import { createSuperAdminRouter } from './routes/superAdminRoutes';
import { walletRouter } from './routes/walletRoutes';

export function createApp(options?: { onRulesUpdated?: (version: number) => void }) {
  const app = express();

  app.use(helmet());
  app.use(
    cors({
      origin: env.CORS_ORIGINS.split(',').map((origin) => origin.trim()),
      credentials: true,
    })
  );
  app.use(express.json({ limit: '1mb' }));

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
