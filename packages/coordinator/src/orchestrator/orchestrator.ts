import crypto from 'node:crypto';
import {
  AutoBookError,
  DEFAULT_SITE_CONFIG,
  runPreFlightValidation,
  SiteConfigSchema,
  type DecryptedBatchPayload,
  type SiteConfig,
} from '@autobook/shared';
import type { AutoBookRepository } from '../db/repository.js';
import type { CoordinatorWsHub } from '../ws/hub.js';

export interface TestLoginInput {
  runId?: string;
  loginId?: string;
  label?: string;
  username?: string;
  password?: string;
  customerCount?: number;
  adapterName?: 'mock' | 'live';
  targetUrl?: string;
  siteConfig?: Partial<SiteConfig>;
}

export class RunOrchestrator {
  constructor(
    private readonly repo: AutoBookRepository,
    private readonly hub: CoordinatorWsHub
  ) {}

  startStaging(runId: string): { assignedBatches: number; workersUsed: string[] } {
    const run = this.repo.getRun(runId);
    if (!run) throw new Error('RUN_NOT_FOUND');

    const logins = this.repo.listLogins(runId);
    const customers = this.repo.listCustomers(runId);
    const validation = runPreFlightValidation(logins, customers);
    if (!validation.valid) {
      throw new Error(
        `Pre-flight validation failed (${validation.errors.length} error(s)): ${validation.errors[0]?.message}`
      );
    }

    const onlineWorkerIds = this.hub.getOnlineWorkerIds();
    if (onlineWorkerIds.length === 0) {
      throw new Error('No online WorkerHost connected. Start a worker first.');
    }

    const workerMeta = this.repo
      .listWorkers()
      .filter((w) => onlineWorkerIds.includes(w.id));
    const batches = this.repo.buildDecryptedBatches(runId);
    if (batches.length === 0) {
      throw new Error('No logins with assigned customers found.');
    }

    // Proportional capacity-weighted distribution across online workers
    const workerBuckets = new Map<string, DecryptedBatchPayload[]>();
    for (const id of onlineWorkerIds) workerBuckets.set(id, []);

    const capacities = workerMeta.map((w) => ({
      id: w.id,
      cap: Math.max(1, w.shardsCount * w.contextsPerShard),
      count: 0,
    }));

    for (const batch of batches) {
      capacities.sort((a, b) => a.count / a.cap - b.count / b.cap);
      const target = capacities[0];
      target.count += 1;
      workerBuckets.get(target.id)!.push(batch);
    }

    const targetUrl =
      run.targetUrl.trim() ||
      (run.adapterName === 'live' ? (process.env.LIVE_LOGIN_URL ?? '').trim() : '');
    if (!targetUrl) {
      throw new Error('LIVE_LOGIN_URL is not configured. Set LIVE_LOGIN_URL in .env or enter the target URL in Runs & Config.');
    }

    const workersUsed: string[] = [];
    for (const [workerId, assigned] of workerBuckets.entries()) {
      if (assigned.length === 0) continue;
      workersUsed.push(workerId);
      this.repo.assignWorkerToSessions(
        runId,
        workerId,
        assigned.map((b) => b.sessionRunId)
      );
      this.hub.sendToWorker(workerId, {
        type: 'ASSIGN_BATCHES',
        runId,
        adapterName: run.adapterName,
        targetUrl,
        burstConfig: run.burstConfig,
        siteConfig: run.siteConfig,
        batches: assigned,
      });
      this.hub.sendToWorker(workerId, {
        type: 'START_STAGING',
        runId,
      });
    }

    this.repo.updateRunStatus(runId, 'STAGING');
    this.hub.broadcastUi({ type: 'RUN_UPDATED', runId, status: 'STAGING' });
    this.hub.recordAndBroadcastLogs([
      {
        runId,
        sessionRunId: null,
        loginLabel: null,
        workerId: null,
        shardId: null,
        level: 'info',
        stage: 'SYSTEM',
        code: 'STAGING_STARTED',
        source: 'RunOrchestrator.startStaging',
        url: targetUrl,
        selector: null,
        stack: null,
        message: `Started staging ${batches.length} login session(s) on ${workersUsed.join(', ')} (${targetUrl}).`,
        timestamp: Date.now(),
      },
    ]);

    return { assignedBatches: batches.length, workersUsed };
  }

  armRun(runId: string): { workersArmed: string[] } {
    const run = this.repo.getRun(runId);
    if (!run) throw new Error('RUN_NOT_FOUND');

    const sessions = this.repo.listSessionRuns(runId);
    const workerIds = [...new Set(sessions.map((s) => s.workerId).filter((v): v is string => Boolean(v)))];
    if (workerIds.length === 0) {
      throw new Error('No staged workers found for this run.');
    }

    this.hub.broadcastToWorkers(workerIds, {
      type: 'ARM_RUN',
      runId,
      burstConfig: run.burstConfig,
      siteConfig: run.siteConfig,
    });

    this.repo.updateRunStatus(runId, 'ARMED');
    this.hub.broadcastUi({ type: 'RUN_UPDATED', runId, status: 'ARMED' });
    return { workersArmed: workerIds };
  }

  abortRun(runId: string): void {
    const run = this.repo.getRun(runId);
    if (!run) throw new Error('RUN_NOT_FOUND');

    const sessions = this.repo.listSessionRuns(runId);
    const workerIds = [...new Set(sessions.map((s) => s.workerId).filter((v): v is string => Boolean(v)))];
    this.hub.broadcastToWorkers(workerIds, {
      type: 'ABORT_RUN',
      runId,
    });
    this.repo.updateRunStatus(runId, 'ABORTED');
    this.hub.broadcastUi({ type: 'RUN_UPDATED', runId, status: 'ABORTED' });
  }

  focusSession(runId: string, sessionRunId: string): boolean {
    const session = this.repo.listSessionRuns(runId).find((s) => s.id === sessionRunId);
    if (!session || !session.workerId) throw new Error('SESSION_WORKER_NOT_FOUND');
    return this.hub.sendToWorker(session.workerId, {
      type: 'FOCUS_SESSION',
      runId,
      sessionRunId,
    });
  }

  retrySession(runId: string, sessionRunId: string): boolean {
    const session = this.repo.listSessionRuns(runId).find((s) => s.id === sessionRunId);
    if (!session || !session.workerId) throw new Error('SESSION_WORKER_NOT_FOUND');
    if (session.upiSubmittedFlag) {
      throw new Error('CANNOT_RETRY_AFTER_UPI_SUBMITTED');
    }
    return this.hub.sendToWorker(session.workerId, {
      type: 'RETRY_SESSION',
      runId,
      sessionRunId,
    });
  }

  swapBackupLogin(runId: string, sessionRunId: string, backupLoginId?: string): DecryptedBatchPayload {
    const session = this.repo.listSessionRuns(runId).find((s) => s.id === sessionRunId);
    if (!session) throw new Error('SESSION_NOT_FOUND');
    if (session.upiSubmittedFlag) {
      throw new Error('CANNOT_SWAP_AFTER_UPI_SUBMITTED');
    }

    const updatedBatch = this.repo.swapSessionToBackupLogin(runId, sessionRunId, backupLoginId);
    if (session.workerId) {
      this.hub.sendToWorker(session.workerId, {
        type: 'RETRY_SESSION',
        runId,
        sessionRunId,
        updatedBatch,
      });
    }
    this.hub.broadcastUi({
      type: 'ALERT',
      level: 'info',
      message: `Swapped session onto backup login "${updatedBatch.label}" (${updatedBatch.username}).`,
    });
    return updatedBatch;
  }

  testLogin(input: TestLoginInput): {
    ok: true;
    testId: string;
    workerId: string;
    adapterName: 'mock' | 'live';
    targetUrl: string;
    label: string;
  } {
    const onlineWorkerIds = this.hub.getOnlineWorkerIds();
    if (onlineWorkerIds.length === 0) {
      throw new AutoBookError({
        code: 'NO_ONLINE_WORKER',
        stage: 'LOGIN',
        source: 'RunOrchestrator.testLogin',
        message: 'No online WorkerHost connected. Start Coordinator & Worker with `npm.cmd start` first.',
      });
    }

    let resolvedRunId = input.runId?.trim() || 'test-login';
    let label = input.label?.trim() || '';
    let username = input.username?.trim() || '';
    let password = input.password ?? '';
    let resolvedCustomerCount = input.customerCount ?? 0;

    if (input.loginId) {
      const loginMeta = this.repo.getLogin(input.loginId);
      if (loginMeta && resolvedCustomerCount <= 0) {
        resolvedCustomerCount = loginMeta.customerCount;
      }
      if (!username || !password) {
        const creds = this.repo.getDecryptedLoginCredentials(input.loginId);
        resolvedRunId = input.runId?.trim() || creds.runId;
        label = label || creds.label;
        username = username || creds.username;
        password = password || creds.password;
      }
    }

    const customerCount = Math.min(4, Math.max(1, resolvedCustomerCount || 1));

    if (!username || !password) {
      throw new AutoBookError({
        code: 'LOGIN_CREDENTIALS_MISSING',
        stage: 'LOGIN',
        source: 'RunOrchestrator.testLogin',
        message: 'Username and password are required to run Test Login.',
      });
    }

    const dbRun = this.repo.getRun(resolvedRunId);
    const liveEnvUrl = (process.env.LIVE_LOGIN_URL ?? '').trim();
    const adapterName: 'mock' | 'live' =
      input.adapterName ?? dbRun?.adapterName ?? (liveEnvUrl ? 'live' : 'mock');

    const targetUrl =
      input.targetUrl?.trim() ||
      (adapterName === 'live'
        ? liveEnvUrl || (dbRun?.adapterName === 'live' ? dbRun.targetUrl.trim() : '')
        : dbRun?.targetUrl?.trim() || 'http://127.0.0.1:4100');

    if (!targetUrl) {
      throw new AutoBookError({
        code: 'LIVE_LOGIN_URL_MISSING',
        stage: 'LOGIN',
        source: 'RunOrchestrator.testLogin',
        message: 'LIVE_LOGIN_URL is not configured. Set LIVE_LOGIN_URL in .env or enter Target URL in Runs & Config.',
      });
    }

    const siteConfig = SiteConfigSchema.parse({
      ...DEFAULT_SITE_CONFIG,
      ...(dbRun?.siteConfig ?? {}),
      ...(input.siteConfig ?? {}),
    });

    const testId = crypto.randomUUID();
    const workerId = onlineWorkerIds[0];
    const effectiveLabel = label || username;

    const sent = this.hub.sendToWorker(workerId, {
      type: 'TEST_LOGIN',
      testId,
      runId: resolvedRunId,
      adapterName,
      targetUrl,
      label: effectiveLabel,
      username,
      password,
      customerCount,
      siteConfig,
    });

    if (!sent) {
      throw new AutoBookError({
        code: 'WORKER_SEND_FAILED',
        stage: 'LOGIN',
        source: 'RunOrchestrator.testLogin',
        url: targetUrl,
        message: `Worker "${workerId}" disconnected before Test Login could be dispatched.`,
      });
    }

    this.hub.recordAndBroadcastLogs([
      {
        runId: resolvedRunId,
        sessionRunId: `test:${testId}`,
        loginLabel: effectiveLabel,
        workerId,
        shardId: 0,
        level: 'info',
        stage: 'LOGIN',
        code: 'TEST_LOGIN_DISPATCHED',
        source: 'RunOrchestrator.testLogin',
        url: targetUrl,
        selector: null,
        stack: null,
        message: `Dispatched Test Login for "${effectiveLabel}" (${username}) to ${workerId} (${targetUrl}).`,
        timestamp: Date.now(),
      },
    ]);

    return {
      ok: true,
      testId,
      workerId,
      adapterName,
      targetUrl,
      label: effectiveLabel,
    };
  }
}
