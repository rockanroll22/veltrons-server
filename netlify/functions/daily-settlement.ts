import { runDailyMidnightSettlement } from '../../src/services/dailySettlementService';

export const config = {
  // Runs every day at 12:00 AM IST (18:30 UTC)
  schedule: '30 18 * * *',
};

export default async function handler() {
  const summary = await runDailyMidnightSettlement();
  console.log('[Netlify Cron] 12:00 AM Daily Settlement completed:', summary);
  return new Response(JSON.stringify({ success: true, data: summary }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}
