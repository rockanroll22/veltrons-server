import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'staging', 'production', 'test']).default('development'),
  API_PORT: z.coerce.number().int().positive().default(4000),
  API_PREFIX: z.string().default('/api/v1'),
  CORS_ORIGINS: z.string().default('http://localhost:3000,http://localhost:5173'),
  DATABASE_URL: z.string().default('postgresql://bodh_user:bodh_dev_password@localhost:5432/bodh_db?schema=public'),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  REWARD_ENGINE_SIMULATION_MODE: z
    .string()
    .transform((v) => v !== 'false')
    .default('true'),
});

export const env = envSchema.parse(process.env);
