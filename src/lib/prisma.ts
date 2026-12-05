import { PrismaClient } from '@prisma/client';

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

export function getDatabaseUrl(): string | undefined {
  const netlifyUrl = process.env.NETLIFY_DATABASE_URL?.trim();
  if (netlifyUrl) return netlifyUrl;

  const url = process.env.DATABASE_URL?.trim();
  if (!url || url.includes('user:password@host')) return undefined;
  return url;
}

export function isDatabaseConfigured(): boolean {
  return Boolean(getDatabaseUrl());
}

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    datasourceUrl: getDatabaseUrl(),
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
  });

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}
