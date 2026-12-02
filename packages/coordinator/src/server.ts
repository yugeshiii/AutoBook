import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import websocket from '@fastify/websocket';
import { SecretVault } from './crypto/secrets.js';
import { openDatabase } from './db/database.js';
import { AutoBookRepository } from './db/repository.js';
import { RunOrchestrator } from './orchestrator/orchestrator.js';
import { registerApiRoutes } from './routes/api.js';
import { CoordinatorWsHub } from './ws/hub.js';

export interface CoordinatorAppOptions {
  dbPath?: string;
  encryptionKeyHex?: string;
  keyFilePath?: string;
  logger?: boolean;
}

export async function createCoordinatorApp(options: CoordinatorAppOptions = {}): Promise<{
  app: FastifyInstance;
  repo: AutoBookRepository;
  hub: CoordinatorWsHub;
  orchestrator: RunOrchestrator;
  close: () => Promise<void>;
}> {
  const dbPath = options.dbPath ?? process.env.DB_PATH ?? path.resolve(process.cwd(), 'data', 'autobook.db');
  const eventLogPath =
    dbPath === ':memory:' ? undefined : path.join(path.dirname(dbPath), 'autobook-events.jsonl');
  const db = openDatabase(dbPath);
  const vault = new SecretVault(options.encryptionKeyHex, options.keyFilePath);
  const repo = new AutoBookRepository(db, vault);
  const hub = new CoordinatorWsHub(repo, eventLogPath);
  const orchestrator = new RunOrchestrator(repo, hub);

  const app = Fastify({ logger: options.logger ?? false });
  await app.register(cors, { origin: true });
  await app.register(multipart, { limits: { fileSize: 20 * 1024 * 1024 } });
  await app.register(websocket);

  registerApiRoutes(app, repo, orchestrator, hub);

  app.get('/ws/worker', { websocket: true }, (socket, req) => {
    hub.registerWorkerSocket(socket, req.ip);
  });

  app.get('/ws/ui', { websocket: true }, (socket) => {
    hub.registerUiSocket(socket);
  });

  const close = async () => {
    hub.closeAll();
    await app.close();
    db.close();
  };

  return { app, repo, hub, orchestrator, close };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith('server.ts') ||
  process.argv[1] && path.resolve(process.argv[1]).endsWith('server.js');

function loadRootEnv(): void {
  if (typeof process.loadEnvFile !== 'function') return;
  for (const candidate of [
    path.resolve(process.cwd(), '.env'),
    path.resolve(process.cwd(), '..', '..', '.env'),
  ]) {
    if (fs.existsSync(candidate)) {
      process.loadEnvFile(candidate);
      return;
    }
  }
}

if (isMain) {
  loadRootEnv();
  const host = process.env.COORDINATOR_HOST ?? '127.0.0.1';
  const port = Number(process.env.COORDINATOR_PORT ?? 4000);
  createCoordinatorApp({ logger: false })
    .then(async ({ app, close }) => {
      await app.listen({ host, port });
      console.log(`[Coordinator] Listening on http://${host}:${port}`);
      const shutdown = async () => {
        await close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('[Coordinator] Fatal startup error:', err);
      process.exit(1);
    });
}
