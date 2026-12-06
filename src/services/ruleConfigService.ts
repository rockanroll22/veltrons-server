import type { Prisma } from '@prisma/client';
import { isDatabaseConfigured, prisma } from '../lib/prisma';
import {
  DEFAULT_BODH_RULE_CONFIG,
  bodhDynamicRuleConfigSchema,
  type BodhDynamicRuleConfig,
} from '../types/rules';

export interface RuleVersionEntry {
  version: number;
  config: BodhDynamicRuleConfig;
  updatedBy: string;
  note: string;
  updatedAt: string;
}

const versionHistory: RuleVersionEntry[] = [
  {
    version: 1,
    config: structuredClone(DEFAULT_BODH_RULE_CONFIG),
    updatedBy: 'SYSTEM_DEFAULT',
    note: 'Initial Final Consolidated Veltrons Plan defaults',
    updatedAt: new Date().toISOString(),
  },
];

function parseRuleConfigWithDefaults(raw: unknown): BodhDynamicRuleConfig {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const merged = {
    ...DEFAULT_BODH_RULE_CONFIG,
    ...obj,
    general: {
      ...DEFAULT_BODH_RULE_CONFIG.general,
      ...(obj.general && typeof obj.general === 'object' ? obj.general : {}),
    },
  };
  return bodhDynamicRuleConfigSchema.parse(merged);
}

export async function getActiveRuleVersion(): Promise<RuleVersionEntry> {
  if (!isDatabaseConfigured()) {
    return versionHistory[versionHistory.length - 1];
  }

  const latest = await prisma.rewardRuleVersion.findFirst({
    orderBy: { versionNumber: 'desc' },
  });

  if (!latest) {
    const seeded = await prisma.rewardRuleVersion.create({
      data: {
        versionNumber: 1,
        name: 'Initial Veltrons Plan Defaults',
        status: 'ACTIVE',
        config: DEFAULT_BODH_RULE_CONFIG as unknown as Prisma.InputJsonValue,
        isSimulationOnly: DEFAULT_BODH_RULE_CONFIG.simulationOnly,
        effectiveFrom: new Date(),
      },
    });
    return {
      version: seeded.versionNumber,
      config: DEFAULT_BODH_RULE_CONFIG,
      updatedBy: 'SYSTEM_DEFAULT',
      note: seeded.name,
      updatedAt: seeded.createdAt.toISOString(),
    };
  }

  return {
    version: latest.versionNumber,
    config: parseRuleConfigWithDefaults(latest.config),
    updatedBy: latest.approvedById ?? 'SUPER_ADMIN',
    note: latest.name,
    updatedAt: latest.updatedAt.toISOString(),
  };
}

export async function getRuleVersionHistory(): Promise<RuleVersionEntry[]> {
  if (!isDatabaseConfigured()) {
    return [...versionHistory].reverse();
  }

  const rows = await prisma.rewardRuleVersion.findMany({
    orderBy: { versionNumber: 'desc' },
    take: 25,
  });

  if (rows.length === 0) {
    const active = await getActiveRuleVersion();
    return [active];
  }

  return rows.map((row) => ({
    version: row.versionNumber,
    config: parseRuleConfigWithDefaults(row.config),
    updatedBy: row.approvedById ?? 'SUPER_ADMIN',
    note: row.name,
    updatedAt: row.updatedAt.toISOString(),
  }));
}

export async function updateRuleConfig(params: {
  config: unknown;
  updatedBy: string;
  note?: string;
}): Promise<RuleVersionEntry> {
  const validated = bodhDynamicRuleConfigSchema.parse(params.config);
  const current = await getActiveRuleVersion();
  const nextVersion = current.version + 1;
  const noteText = params.note?.trim() || 'Super Admin dynamic rule update';

  if (!isDatabaseConfigured()) {
    const next: RuleVersionEntry = {
      version: nextVersion,
      config: validated,
      updatedBy: params.updatedBy,
      note: noteText,
      updatedAt: new Date().toISOString(),
    };
    versionHistory.push(next);
    return next;
  }

  const created = await prisma.rewardRuleVersion.create({
    data: {
      versionNumber: nextVersion,
      name: noteText.slice(0, 120),
      status: 'ACTIVE',
      config: validated as unknown as Prisma.InputJsonValue,
      isSimulationOnly: validated.simulationOnly,
      effectiveFrom: new Date(),
    },
  });

  return {
    version: created.versionNumber,
    config: validated,
    updatedBy: params.updatedBy,
    note: created.name,
    updatedAt: created.createdAt.toISOString(),
  };
}
