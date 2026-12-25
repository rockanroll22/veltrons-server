import http from 'node:http';
import { Server } from 'socket.io';
import { createApp } from './app';
import { env } from './config/env';
import { runDailyMidnightSettlement } from './services/dailySettlementService';
import { syncAllReservedGlobalSeats, syncSalaryCycleDurations } from './services/topupService';
import { mergeDuplicateWallets } from './services/ledgerService';
import { initRealtime } from './lib/realtime';
import { startTelegramBot } from './services/telegramBotService';

function startMidnightSettlementScheduler() {
  const scheduleNext = () => {
    const now = new Date();
    const nextMidnight = new Date(now);
    nextMidnight.setHours(24, 0, 5, 0); // 12:00:05 AM local time
    const delayMs = Math.max(1000, nextMidnight.getTime() - now.getTime());

    setTimeout(async () => {
      try {
        const summary = await runDailyMidnightSettlement();
        console.log('[Cron 12:00 AM] Daily Settlement completed:', summary);
      } catch (err) {
        console.error('[Cron 12:00 AM] Daily Settlement failed:', err);
      } finally {
        scheduleNext();
      }
    }, delayMs).unref();
  };

  scheduleNext();
}

let io: Server;
const app = createApp({
  onRulesUpdated: (version) => {
    io?.emit('rules:updated', { version, updatedAt: new Date().toISOString() });
  },
});
const server = http.createServer(app);

io = new Server(server, {
  cors: {
    origin: env.CORS_ORIGINS.split(',').map((origin) => origin.trim()),
    credentials: true,
  },
});

initRealtime(io);

server.listen(env.API_PORT, () => {
  console.log(`BODH API listening on port ${env.API_PORT} (${env.NODE_ENV})`);
  mergeDuplicateWallets()
    .then((m) => {
      if (m.mergedGroups > 0) {
        console.log('[Startup] Merged duplicate wallets:', m);
      }
      return syncAllReservedGlobalSeats();
    })
    .then((res) => {
      if (res.totalClaimedSeats > 0) {
        console.log('[Startup] Auto-claimed reserved Global Team seats:', res);
      }
      return syncSalaryCycleDurations();
    })
    .then((sc) => {
      if (sc.updatedCount > 0) {
        console.log('[Startup] Updated SalaryCycle durations (180/360 days):', sc);
      }
    })
    .catch((err) => {
      console.error('[Startup] Wallet merge / Global Team sync failed:', err);
    });
  if (env.CRON_ENABLED) {
    startMidnightSettlementScheduler();
    console.log('[Cron] 12:00 AM daily settlement scheduler enabled');
  } else {
    console.log('[Cron] Local scheduler disabled (set CRON_ENABLED=true to enable)');
  }
  startTelegramBot();
});
