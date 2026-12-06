import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { INITIAL_BODH_RULE_CONFIG } from '../src/types/common';
import { createApp } from '../src/app';

describe('BODH API Foundation', () => {
  const app = createApp();

  it('GET /health returns service status and simulation mode', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.service).toBe('veltrons-api');
    expect(res.body.data.simulationMode).toBe(true);
  });

  it('GET /api/v1/health confirms multi-leg MLM architecture', async () => {
    const res = await request(app).get('/api/v1/health');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.mlmStructure).toBe('MULTI_LEG_UNILEVEL');
    expect(INITIAL_BODH_RULE_CONFIG.systemPoolSplit.matchingPct).toBe(30);
  });
});
