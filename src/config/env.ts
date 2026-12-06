import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'staging', 'production', 'test']).default('development'),
  API_PORT: z.coerce.number().int().positive().default(4000),
  API_PREFIX: z.string().default('/api/v1'),
  CORS_ORIGINS: z.string().default('http://localhost:3000,http://localhost:5173'),
  DATABASE_URL: z.string().optional().default(''),
  REDIS_URL: z.string().optional().default(''),
  REWARD_ENGINE_SIMULATION_MODE: z
    .string()
    .transform((v) => v !== 'false')
    .default('true'),
  CRON_ENABLED: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? v === 'true' : process.env.NODE_ENV === 'production')),
});

export const env = envSchema.parse(process.env);
