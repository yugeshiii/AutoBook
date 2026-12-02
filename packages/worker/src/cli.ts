import fs from 'node:fs';
import path from 'node:path';
import { WorkerHost } from './host/worker-host.js';

if (typeof process.loadEnvFile === 'function') {
  for (const candidate of [
    path.resolve(process.cwd(), '.env'),
    path.resolve(process.cwd(), '..', '..', '.env'),
  ]) {
    if (fs.existsSync(candidate)) {
      process.loadEnvFile(candidate);
      break;
    }
  }
}

const workerId = process.env.WORKER_ID ?? 'pc-primary';
const coordinatorWsUrl = process.env.COORDINATOR_WS_URL ?? 'ws://127.0.0.1:4000/ws/worker';
const shardsCount = Number(process.env.WORKER_SHARDS ?? 5);
const contextsPerShard = Number(process.env.WORKER_CONTEXTS_PER_SHARD ?? 10);

const host = new WorkerHost({
  workerId,
  coordinatorWsUrl,
  shardsCount,
  contextsPerShard,
});

host.start().catch((err) => {
  console.error('[Worker CLI] Fatal startup error:', err);
  process.exit(1);
});

const shutdown = async () => {
  await host.stop();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
