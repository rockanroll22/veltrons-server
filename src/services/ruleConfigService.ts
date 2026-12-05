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
    note: 'Initial Final Consolidated BODH Plan defaults',
    updatedAt: new Date().toISOString(),
  },
];

export function getActiveRuleVersion(): RuleVersionEntry {
  return versionHistory[versionHistory.length - 1];
}

export function getRuleVersionHistory(): RuleVersionEntry[] {
  return [...versionHistory].reverse();
}

export function updateRuleConfig(params: {
  config: unknown;
  updatedBy: string;
  note?: string;
}): RuleVersionEntry {
  const validated = bodhDynamicRuleConfigSchema.parse(params.config);
  const current = getActiveRuleVersion();
  const next: RuleVersionEntry = {
    version: current.version + 1,
    config: validated,
    updatedBy: params.updatedBy,
    note: params.note?.trim() || 'Super Admin dynamic rule update',
    updatedAt: new Date().toISOString(),
  };
  versionHistory.push(next);
  return next;
}
