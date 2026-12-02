import { fork, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import {
  CoordinatorToWorkerMessageSchema,
  type CoordinatorToWorkerMessage,
  type FocusQueueState,
  type HostToShardMessage,
  type ShardToHostMessage,
  type WorkerToCoordinatorMessage,
} from '@autobook/shared';

interface FocusEntry {
  shardId: number;
  sessionRunId: string;
  label: string;
  stage: 'CAPTCHA_1' | 'CAPTCHA_2' | 'MANUAL';
}

export interface WorkerHostOptions {
  workerId: string;
  coordinatorWsUrl: string;
  shardsCount: number;
  contextsPerShard: number;
  headless?: boolean;
}

export class WorkerHost {
  private ws: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private readonly shards = new Map<number, ChildProcess>();
  private readonly sessionToShard = new Map<string, number>();

  // Strict per-PC Focus Queue Mutex (guarantees only 1 browser window pops to front at a time)
  private activeFocus: FocusEntry | null = null;
  private readonly focusQueue: FocusEntry[] = [];
  private stopping = false;

  constructor(private readonly options: WorkerHostOptions) {}

  async start(): Promise<void> {
    await this.spawnShards();
    this.connectToCoordinator();
    this.startHeartbeat();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    for (const child of this.shards.values()) {
      this.sendToShard(child, { type: 'SHARD_SHUTDOWN' });
    }
    this.ws?.close();
    this.shards.clear();
  }

  private async spawnShards(): Promise<void> {
    const currentFile = fileURLToPath(import.meta.url);
    const ext = path.extname(currentFile); // '.ts' under tsx, '.js' under dist
    const shardEntry = path.resolve(path.dirname(currentFile), '..', 'shard', `shard-process${ext}`);

    const readyPromises: Promise<void>[] = [];

    for (let shardId = 0; shardId < this.options.shardsCount; shardId += 1) {
      readyPromises.push(
        new Promise<void>((resolve) => {
          const child = fork(shardEntry, [], {
            execArgv: ext === '.ts' ? process.execArgv : [],
            env: {
              ...process.env,
              SHARD_ID: String(shardId),
              WORKER_ID: this.options.workerId,
              AUTOBOOK_HEADLESS: this.options.headless ? '1' : process.env.AUTOBOOK_HEADLESS ?? '0',
            },
            stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
          });

          child.on('message', (msg: ShardToHostMessage) => {
            if (msg.type === 'SHARD_READY') {
              resolve();
              return;
            }
            this.handleShardMessage(msg);
          });

          child.on('exit', (code) => {
            if (!this.stopping) {
              console.error(`[WorkerHost] Shard #${shardId} exited unexpectedly (code=${code}).`);
            }
          });

          this.shards.set(shardId, child);
        })
      );
    }

    await Promise.all(readyPromises);
    console.log(
      `[WorkerHost:${this.options.workerId}] Spawned ${this.shards.size} Chromium shard(s) (capacity ${this.options.shardsCount * this.options.contextsPerShard} sessions).`
    );
  }

  private connectToCoordinator(): void {
    if (this.stopping) return;
    const ws = new WebSocket(this.options.coordinatorWsUrl);
    this.ws = ws;

    ws.on('open', () => {
      console.log(`[WorkerHost:${this.options.workerId}] Connected to Coordinator at ${this.options.coordinatorWsUrl}`);
      this.sendToCoordinator({
        type: 'WORKER_HELLO',
        workerId: this.options.workerId,
        hostname: os.hostname(),
        shardsCount: this.options.shardsCount,
        contextsPerShard: this.options.contextsPerShard,
      });
      this.publishFocusQueue();
    });

    ws.on('message', (raw) => {
      try {
        const msg = CoordinatorToWorkerMessageSchema.parse(JSON.parse(String(raw)));
        this.handleCoordinatorMessage(msg);
      } catch (err) {
        console.error('[WorkerHost] Failed to parse Coordinator message:', err);
      }
    });

    ws.on('close', () => {
      if (this.stopping) return;
      console.warn(`[WorkerHost:${this.options.workerId}] Disconnected from Coordinator; retrying in 2s...`);
      this.reconnectTimer = setTimeout(() => this.connectToCoordinator(), 2000);
    });

    ws.on('error', (err) => {
      if (!this.stopping) {
        console.warn(`[WorkerHost:${this.options.workerId}] WS error: ${err.message}`);
      }
    });
  }

  private startHeartbeat(): void {
    this.heartbeatTimer = setInterval(() => {
      const load = os.loadavg()[0] ?? 0;
      const cpuCount = Math.max(1, os.cpus().length);
      this.sendToCoordinator({
        type: 'WORKER_HEARTBEAT',
        workerId: this.options.workerId,
        ramFreeMb: Math.round(os.freemem() / (1024 * 1024)),
        cpuLoadPct: Number(Math.min(100, (load / cpuCount) * 100).toFixed(1)),
        activeShards: this.shards.size,
      });
    }, 5000);
  }

  private handleCoordinatorMessage(msg: CoordinatorToWorkerMessage): void {
    switch (msg.type) {
      case 'ASSIGN_BATCHES': {
        this.sessionToShard.clear();
        this.activeFocus = null;
        this.focusQueue.length = 0;

        // Round-robin distribute assigned batches across this PC's shards
        const shardBuckets = new Map<number, typeof msg.batches>();
        for (const shardId of this.shards.keys()) shardBuckets.set(shardId, []);

        const shardIds = [...this.shards.keys()];
        msg.batches.forEach((batch, idx) => {
          const targetShardId = shardIds[idx % shardIds.length];
          shardBuckets.get(targetShardId)!.push(batch);
          this.sessionToShard.set(batch.sessionRunId, targetShardId);
        });

        for (const [shardId, batches] of shardBuckets.entries()) {
          const child = this.shards.get(shardId);
          if (!child) continue;
          this.sendToShard(child, {
            type: 'SHARD_ASSIGN',
            runId: msg.runId,
            adapterName: msg.adapterName,
            targetUrl: msg.targetUrl,
            burstConfig: msg.burstConfig,
            siteConfig: msg.siteConfig,
            batches,
          });
        }
        break;
      }
      case 'START_STAGING': {
        for (const child of this.shards.values()) {
          this.sendToShard(child, { type: 'SHARD_START_STAGING', runId: msg.runId });
        }
        break;
      }
      case 'ARM_RUN': {
        for (const child of this.shards.values()) {
          this.sendToShard(child, {
            type: 'SHARD_ARM',
            runId: msg.runId,
            burstConfig: msg.burstConfig,
            siteConfig: msg.siteConfig,
          });
        }
        break;
      }
      case 'ABORT_RUN': {
        this.activeFocus = null;
        this.focusQueue.length = 0;
        this.publishFocusQueue();
        for (const child of this.shards.values()) {
          this.sendToShard(child, { type: 'SHARD_ABORT', runId: msg.runId });
        }
        break;
      }
      case 'FOCUS_SESSION': {
        const shardId = this.sessionToShard.get(msg.sessionRunId);
        const child = shardId !== undefined ? this.shards.get(shardId) : undefined;
        if (child) {
          this.sendToShard(child, { type: 'SHARD_FOCUS_MANUAL', sessionRunId: msg.sessionRunId });
        }
        break;
      }
      case 'RETRY_SESSION': {
        const shardId = this.sessionToShard.get(msg.sessionRunId);
        const child = shardId !== undefined ? this.shards.get(shardId) : undefined;
        if (child) {
          this.sendToShard(child, {
            type: 'SHARD_RETRY_SESSION',
            runId: msg.runId,
            sessionRunId: msg.sessionRunId,
            updatedBatch: msg.updatedBatch,
          });
        }
        break;
      }
      case 'TEST_LOGIN': {
        const child = this.shards.get(0) ?? [...this.shards.values()][0];
        if (child) {
          this.sendToShard(child, {
            type: 'SHARD_TEST_LOGIN',
            testId: msg.testId,
            runId: msg.runId,
            adapterName: msg.adapterName,
            targetUrl: msg.targetUrl,
            label: msg.label,
            username: msg.username,
            password: msg.password,
            customerCount: msg.customerCount,
            siteConfig: msg.siteConfig,
          });
        }
        break;
      }
      case 'PING': {
        this.sendToCoordinator({ type: 'PONG', ts: msg.ts });
        break;
      }
    }
  }

  private handleShardMessage(msg: ShardToHostMessage): void {
    switch (msg.type) {
      case 'SHARD_STATE_BATCH': {
        this.sendToCoordinator({
          type: 'SESSION_STATE_BATCH',
          workerId: this.options.workerId,
          updates: msg.updates,
        });
        break;
      }
      case 'SHARD_LOG_BATCH': {
        this.sendToCoordinator({
          type: 'SESSION_LOG_BATCH',
          workerId: this.options.workerId,
          logs: msg.logs,
        });
        break;
      }
      case 'FOCUS_REQUEST': {
        const entry: FocusEntry = {
          shardId: msg.shardId,
          sessionRunId: msg.sessionRunId,
          label: msg.label,
          stage: msg.stage,
        };
        if (!this.activeFocus) {
          this.grantFocus(entry);
        } else {
          this.focusQueue.push(entry);
          this.publishFocusQueue();
        }
        break;
      }
      case 'FOCUS_RELEASED': {
        if (this.activeFocus?.sessionRunId === msg.sessionRunId) {
          this.activeFocus = null;
          const next = this.focusQueue.shift();
          if (next) {
            this.grantFocus(next);
          } else {
            this.publishFocusQueue();
          }
        }
        break;
      }
      case 'SHARD_ERROR': {
        console.error(`[WorkerHost] Shard #${msg.shardId} error: ${msg.message}`);
        break;
      }
      case 'SHARD_READY':
        break;
    }
  }

  private grantFocus(entry: FocusEntry): void {
    this.activeFocus = entry;
    const child = this.shards.get(entry.shardId);
    if (child) {
      this.sendToShard(child, {
        type: 'FOCUS_GRANTED',
        sessionRunId: entry.sessionRunId,
        stage: entry.stage,
      });
    }
    this.publishFocusQueue();
  }

  private publishFocusQueue(): void {
    const queue: FocusQueueState = {
      workerId: this.options.workerId,
      activeSessionRunId: this.activeFocus?.sessionRunId ?? null,
      activeLabel: this.activeFocus?.label ?? null,
      activeStage: this.activeFocus?.stage ?? null,
      queuedCount: this.focusQueue.length,
      queuedSessionIds: this.focusQueue.map((e) => e.sessionRunId),
    };
    this.sendToCoordinator({ type: 'FOCUS_QUEUE_UPDATE', queue });
  }

  private sendToShard(child: ChildProcess, msg: HostToShardMessage): void {
    if (child.connected) {
      child.send(msg);
    }
  }

  private sendToCoordinator(msg: WorkerToCoordinatorMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }
}
