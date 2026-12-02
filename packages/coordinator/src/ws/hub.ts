import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { WebSocket } from 'ws';
import {
  WorkerToCoordinatorMessageSchema,
  type CoordinatorToUiMessage,
  type CoordinatorToWorkerMessage,
  type FocusQueueState,
  type RunLogEntryDto,
  type SessionLogPayload,
  type SessionTelemetryUpdate,
} from '@autobook/shared';
import type { AutoBookRepository } from '../db/repository.js';

export class CoordinatorWsHub {
  private readonly workers = new Map<string, WebSocket>();
  private readonly uiClients = new Set<WebSocket>();
  private readonly focusQueues = new Map<string, FocusQueueState>();
  private pendingUiBatch = new Map<string, SessionTelemetryUpdate[]>();
  private flushTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly repo: AutoBookRepository,
    private readonly eventLogPath?: string
  ) {}

  registerUiSocket(socket: WebSocket): void {
    this.uiClients.add(socket);
    socket.on('close', () => {
      this.uiClients.delete(socket);
    });
    // Send initial workers & focus queues snapshot
    this.sendToSocket(socket, {
      type: 'WORKERS_UPDATED',
      workers: this.repo.listWorkers(),
    });
    for (const queue of this.focusQueues.values()) {
      this.sendToSocket(socket, { type: 'FOCUS_QUEUE_UPDATED', queue });
    }
  }

  registerWorkerSocket(socket: WebSocket, remoteIp?: string): void {
    let boundWorkerId: string | null = null;

    socket.on('message', (raw) => {
      try {
        const parsed = WorkerToCoordinatorMessageSchema.parse(JSON.parse(String(raw)));

        switch (parsed.type) {
          case 'WORKER_HELLO': {
            boundWorkerId = parsed.workerId;
            this.workers.set(parsed.workerId, socket);
            this.repo.upsertWorker({
              id: parsed.workerId,
              hostname: parsed.hostname,
              ipAddress: remoteIp ?? null,
              shardsCount: parsed.shardsCount,
              contextsPerShard: parsed.contextsPerShard,
              status: 'ONLINE',
              ramFreeMb: null,
              cpuLoadPct: null,
            });
            this.broadcastUi({ type: 'WORKERS_UPDATED', workers: this.repo.listWorkers() });
            break;
          }
          case 'WORKER_HEARTBEAT': {
            const existing = this.repo.listWorkers().find((w) => w.id === parsed.workerId);
            if (existing) {
              this.repo.upsertWorker({
                ...existing,
                status: 'ONLINE',
                ramFreeMb: parsed.ramFreeMb,
                cpuLoadPct: parsed.cpuLoadPct,
              });
              this.broadcastUi({ type: 'WORKERS_UPDATED', workers: this.repo.listWorkers() });
            }
            break;
          }
          case 'SESSION_STATE_BATCH': {
            this.repo.applyTelemetryUpdates(parsed.updates);
            this.enqueueUiTelemetry(parsed.updates);
            break;
          }
          case 'SESSION_LOG_BATCH': {
            this.recordAndBroadcastLogs(parsed.logs);
            break;
          }
          case 'FOCUS_QUEUE_UPDATE': {
            this.focusQueues.set(parsed.queue.workerId, parsed.queue);
            this.broadcastUi({ type: 'FOCUS_QUEUE_UPDATED', queue: parsed.queue });
            break;
          }
          case 'PONG':
            break;
        }
      } catch (err) {
        console.error('[CoordinatorWsHub] Invalid worker message:', err);
      }
    });

    socket.on('close', () => {
      if (boundWorkerId) {
        if (this.workers.get(boundWorkerId) === socket) {
          this.workers.delete(boundWorkerId);
        }
        this.repo.markWorkerOffline(boundWorkerId);
        this.focusQueues.delete(boundWorkerId);
        this.broadcastUi({ type: 'WORKERS_UPDATED', workers: this.repo.listWorkers() });
      }
    });
  }

  getOnlineWorkerIds(): string[] {
    const online: string[] = [];
    for (const [id, ws] of this.workers.entries()) {
      if (ws.readyState === ws.OPEN) {
        online.push(id);
      }
    }
    return online;
  }

  sendToWorker(workerId: string, msg: CoordinatorToWorkerMessage): boolean {
    const ws = this.workers.get(workerId);
    if (!ws || ws.readyState !== ws.OPEN) return false;
    ws.send(JSON.stringify(msg));
    return true;
  }

  broadcastToWorkers(workerIds: string[], msg: CoordinatorToWorkerMessage): void {
    const payload = JSON.stringify(msg);
    for (const id of workerIds) {
      const ws = this.workers.get(id);
      if (ws && ws.readyState === ws.OPEN) {
        ws.send(payload);
      }
    }
  }

  recordAndBroadcastLogs(entries: SessionLogPayload[]): RunLogEntryDto[] {
    if (entries.length === 0) return [];

    // Persist logs whose runId exists in SQLite; keep ephemeral logs (e.g. Local-mode Test Login)
    // in memory and still broadcast them to connected UI clients without triggering FK errors.
    const existingRuns = new Map<string, boolean>();
    const persistedEntries: SessionLogPayload[] = [];
    const ephemeralEntries: SessionLogPayload[] = [];

    for (const entry of entries) {
      let exists = existingRuns.get(entry.runId);
      if (exists === undefined) {
        exists = this.repo.getRun(entry.runId) !== null;
        existingRuns.set(entry.runId, exists);
      }
      if (exists) {
        persistedEntries.push(entry);
      } else {
        ephemeralEntries.push(entry);
      }
    }

    const saved: RunLogEntryDto[] = [
      ...(persistedEntries.length > 0 ? this.repo.appendLogs(persistedEntries) : []),
      ...ephemeralEntries.map((e) => ({
        id: crypto.randomUUID(),
        runId: e.runId,
        sessionRunId: e.sessionRunId ?? null,
        loginLabel: e.loginLabel ?? null,
        workerId: e.workerId ?? null,
        shardId: e.shardId ?? null,
        level: e.level,
        stage: e.stage,
        code: e.code ?? null,
        source: e.source ?? null,
        url: e.url ?? null,
        selector: e.selector ?? null,
        stack: e.stack ?? null,
        message: e.message,
        createdAt: new Date(e.timestamp).toISOString(),
      })),
    ];

    const byRun = new Map<string, RunLogEntryDto[]>();
    if (this.eventLogPath && saved.length > 0) {
      try {
        fs.mkdirSync(path.dirname(this.eventLogPath), { recursive: true });
        const lines = saved.map((log) => JSON.stringify(log)).join('\n') + '\n';
        fs.appendFileSync(this.eventLogPath, lines, 'utf8');
      } catch (err) {
        console.error('[CoordinatorWsHub] Failed writing event log file:', err);
      }
    }

    for (const log of saved) {
      if (log.level === 'error' || log.level === 'warn') {
        console.error(
          `[AutoBook:${log.level.toUpperCase()}] [${log.stage}] ${log.code ?? ''} (${log.source ?? 'unknown'}) selector=${log.selector ?? '-'} url=${log.url ?? '-'} :: ${log.message}`
        );
      }
      const list = byRun.get(log.runId) ?? [];
      list.push(log);
      byRun.set(log.runId, list);
      if (log.level === 'error') {
        const prefix = log.loginLabel ? `[${log.loginLabel}] ` : '';
        this.broadcastUi({
          type: 'ALERT',
          level: 'error',
          title: log.code ?? `${log.stage} Error`,
          source: log.source,
          selector: log.selector,
          url: log.url,
          message: `${prefix}${log.message}`,
        });
      } else if (log.code === 'TEST_LOGIN_OK') {
        const prefix = log.loginLabel ? `[${log.loginLabel}] ` : '';
        this.broadcastUi({
          type: 'ALERT',
          level: 'success',
          title: 'Login Verified',
          source: log.source,
          url: log.url,
          message: `${prefix}${log.message}`,
        });
      }
    }
    for (const [runId, logs] of byRun.entries()) {
      this.broadcastUi({ type: 'LOGS_BATCH', runId, logs });
    }
    return saved;
  }

  broadcastUi(msg: CoordinatorToUiMessage): void {
    const payload = JSON.stringify(msg);
    for (const client of this.uiClients) {
      if (client.readyState === client.OPEN) {
        client.send(payload);
      }
    }
  }

  private enqueueUiTelemetry(updates: SessionTelemetryUpdate[]): void {
    for (const u of updates) {
      const list = this.pendingUiBatch.get(u.runId) ?? [];
      list.push(u);
      this.pendingUiBatch.set(u.runId, list);
    }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        for (const [runId, updatesForRun] of this.pendingUiBatch.entries()) {
          this.broadcastUi({ type: 'SESSIONS_BATCH', runId, updates: updatesForRun });
        }
        this.pendingUiBatch.clear();
      }, 250);
    }
  }

  private sendToSocket(socket: WebSocket, msg: CoordinatorToUiMessage): void {
    if (socket.readyState === socket.OPEN) {
      socket.send(JSON.stringify(msg));
    }
  }

  closeAll(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    for (const ws of this.workers.values()) ws.close();
    for (const ws of this.uiClients) ws.close();
    this.workers.clear();
    this.uiClients.clear();
  }
}
