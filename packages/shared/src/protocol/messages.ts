import { z } from 'zod';
import {
  BurstConfigSchema,
  LogLevelSchema,
  LogStageSchema,
  SessionStateSchema,
  SiteConfigSchema,
  type RunLogEntryDto,
} from '../types/domain.js';

export const DecryptedCustomerPayloadSchema = z.object({
  id: z.string(),
  slotOrder: z.number().int().min(1).max(4),
  fullName: z.string(),
  age: z.number().int().min(1).max(120),
  gender: z.string(),
  idType: z.string(),
  idNumber: z.string(),
  phone: z.string().nullable(),
  extraFields: z.record(z.string()).default({}),
});

export const DecryptedBatchPayloadSchema = z.object({
  sessionRunId: z.string(),
  runId: z.string(),
  loginId: z.string(),
  label: z.string(),
  username: z.string(),
  password: z.string(),
  upiId: z.string(),
  priority: z.number().int(),
  rankIndex: z.number().int().min(0),
  proxyUrl: z.string().nullable(),
  customers: z.array(DecryptedCustomerPayloadSchema).min(1).max(4),
});

export const SessionTelemetryUpdateSchema = z.object({
  sessionRunId: z.string(),
  runId: z.string(),
  loginId: z.string(),
  workerId: z.string(),
  shardId: z.number().int(),
  state: SessionStateSchema,
  attemptCount: z.number().int().optional(),
  tUnlockMs: z.number().int().nullable().optional(),
  tContinueMs: z.number().int().nullable().optional(),
  tPaymentPageMs: z.number().int().nullable().optional(),
  tProviderMs: z.number().int().nullable().optional(),
  tUpiSentMs: z.number().int().nullable().optional(),
  upiSubmittedFlag: z.boolean().optional(),
  errorCode: z.string().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
  timestamp: z.number().int(),
});
export type SessionTelemetryUpdate = z.infer<typeof SessionTelemetryUpdateSchema>;

export const FocusQueueStateSchema = z.object({
  workerId: z.string(),
  activeSessionRunId: z.string().nullable(),
  activeLabel: z.string().nullable(),
  activeStage: z.enum(['CAPTCHA_1', 'CAPTCHA_2', 'MANUAL']).nullable(),
  queuedCount: z.number().int().min(0),
  queuedSessionIds: z.array(z.string()),
});
export type FocusQueueState = z.infer<typeof FocusQueueStateSchema>;

// Coordinator -> WorkerHost (WebSocket)
export const CoordinatorToWorkerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ASSIGN_BATCHES'),
    runId: z.string(),
    adapterName: z.enum(['mock', 'live']),
    targetUrl: z.string(),
    burstConfig: BurstConfigSchema,
    siteConfig: SiteConfigSchema,
    batches: z.array(DecryptedBatchPayloadSchema),
  }),
  z.object({
    type: z.literal('START_STAGING'),
    runId: z.string(),
  }),
  z.object({
    type: z.literal('ARM_RUN'),
    runId: z.string(),
    burstConfig: BurstConfigSchema,
    siteConfig: SiteConfigSchema,
  }),
  z.object({
    type: z.literal('ABORT_RUN'),
    runId: z.string(),
  }),
  z.object({
    type: z.literal('FOCUS_SESSION'),
    runId: z.string(),
    sessionRunId: z.string(),
  }),
  z.object({
    type: z.literal('RETRY_SESSION'),
    runId: z.string(),
    sessionRunId: z.string(),
    updatedBatch: DecryptedBatchPayloadSchema.optional(),
  }),
  z.object({
    type: z.literal('TEST_LOGIN'),
    testId: z.string(),
    runId: z.string(),
    adapterName: z.enum(['mock', 'live']),
    targetUrl: z.string(),
    label: z.string(),
    username: z.string(),
    password: z.string(),
    customerCount: z.number().int().min(1).max(4).default(1),
    siteConfig: SiteConfigSchema,
  }),
  z.object({
    type: z.literal('PING'),
    ts: z.number().int(),
  }),
]);
export type CoordinatorToWorkerMessage = z.infer<typeof CoordinatorToWorkerMessageSchema>;

export const SessionLogPayloadSchema = z.object({
  runId: z.string(),
  sessionRunId: z.string().nullable().default(null),
  loginLabel: z.string().nullable().default(null),
  workerId: z.string().nullable().default(null),
  shardId: z.number().int().nullable().default(null),
  level: LogLevelSchema,
  stage: LogStageSchema,
  code: z.string().nullable().default(null),
  source: z.string().nullable().optional().default(null),
  url: z.string().nullable().optional().default(null),
  selector: z.string().nullable().optional().default(null),
  stack: z.string().nullable().optional().default(null),
  message: z.string(),
  timestamp: z.number().int(),
});
export type SessionLogPayload = z.infer<typeof SessionLogPayloadSchema>;

// WorkerHost -> Coordinator (WebSocket)
export const WorkerToCoordinatorMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('WORKER_HELLO'),
    workerId: z.string(),
    hostname: z.string(),
    shardsCount: z.number().int().min(1),
    contextsPerShard: z.number().int().min(1),
  }),
  z.object({
    type: z.literal('WORKER_HEARTBEAT'),
    workerId: z.string(),
    ramFreeMb: z.number().int(),
    cpuLoadPct: z.number(),
    activeShards: z.number().int(),
  }),
  z.object({
    type: z.literal('SESSION_STATE_BATCH'),
    workerId: z.string(),
    updates: z.array(SessionTelemetryUpdateSchema),
  }),
  z.object({
    type: z.literal('SESSION_LOG_BATCH'),
    workerId: z.string(),
    logs: z.array(SessionLogPayloadSchema),
  }),
  z.object({
    type: z.literal('FOCUS_QUEUE_UPDATE'),
    queue: FocusQueueStateSchema,
  }),
  z.object({
    type: z.literal('PONG'),
    ts: z.number().int(),
  }),
]);
export type WorkerToCoordinatorMessage = z.infer<typeof WorkerToCoordinatorMessageSchema>;

// WorkerHost <-> ShardProcess (Node IPC)
export type HostToShardMessage =
  | {
      type: 'SHARD_ASSIGN';
      runId: string;
      adapterName: 'mock' | 'live';
      targetUrl: string;
      burstConfig: z.infer<typeof BurstConfigSchema>;
      siteConfig: z.infer<typeof SiteConfigSchema>;
      batches: z.infer<typeof DecryptedBatchPayloadSchema>[];
    }
  | { type: 'SHARD_START_STAGING'; runId: string }
  | {
      type: 'SHARD_ARM';
      runId: string;
      burstConfig: z.infer<typeof BurstConfigSchema>;
      siteConfig: z.infer<typeof SiteConfigSchema>;
    }
  | { type: 'SHARD_ABORT'; runId: string }
  | { type: 'FOCUS_GRANTED'; sessionRunId: string; stage: 'CAPTCHA_1' | 'CAPTCHA_2' | 'MANUAL' }
  | { type: 'SHARD_FOCUS_MANUAL'; sessionRunId: string }
  | {
      type: 'SHARD_RETRY_SESSION';
      runId: string;
      sessionRunId: string;
      updatedBatch?: z.infer<typeof DecryptedBatchPayloadSchema>;
    }
  | {
      type: 'SHARD_TEST_LOGIN';
      testId: string;
      runId: string;
      adapterName: 'mock' | 'live';
      targetUrl: string;
      label: string;
      username: string;
      password: string;
      customerCount: number;
      siteConfig: z.infer<typeof SiteConfigSchema>;
    }
  | { type: 'SHARD_SHUTDOWN' };

export type ShardToHostMessage =
  | { type: 'SHARD_READY'; shardId: number; pid: number }
  | { type: 'SHARD_STATE_BATCH'; shardId: number; updates: SessionTelemetryUpdate[] }
  | { type: 'SHARD_LOG_BATCH'; shardId: number; logs: SessionLogPayload[] }
  | {
      type: 'FOCUS_REQUEST';
      shardId: number;
      sessionRunId: string;
      label: string;
      stage: 'CAPTCHA_1' | 'CAPTCHA_2' | 'MANUAL';
    }
  | { type: 'FOCUS_RELEASED'; shardId: number; sessionRunId: string }
  | { type: 'SHARD_ERROR'; shardId: number; message: string };

// Coordinator -> UI (WebSocket)
export type CoordinatorToUiMessage =
  | { type: 'RUN_UPDATED'; runId: string; status: string }
  | { type: 'SESSIONS_BATCH'; runId: string; updates: SessionTelemetryUpdate[] }
  | { type: 'LOGS_BATCH'; runId: string; logs: RunLogEntryDto[] }
  | { type: 'WORKERS_UPDATED'; workers: unknown[] }
  | { type: 'FOCUS_QUEUE_UPDATED'; queue: FocusQueueState }
  | {
      type: 'ALERT';
      level: 'info' | 'success' | 'warning' | 'error';
      message: string;
      title?: string;
      source?: string | null;
      selector?: string | null;
      url?: string | null;
    };
