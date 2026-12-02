import { z } from 'zod';

export const MAX_CUSTOMERS_PER_LOGIN = 4;

export const GenderSchema = z.enum(['M', 'F', 'T']);
export type Gender = z.infer<typeof GenderSchema>;

export const GENDER_OPTIONS: ReadonlyArray<{ value: Gender; label: string; shortLabel: string }> = [
  { value: 'M', label: 'Male', shortLabel: 'M' },
  { value: 'F', label: 'Female', shortLabel: 'F' },
  { value: 'T', label: 'Transgender', shortLabel: 'T' },
];

export const RunStatusSchema = z.enum([
  'DRAFT',
  'STAGING',
  'ARMED',
  'RUNNING',
  'COMPLETED',
  'ABORTED',
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const SessionStateSchema = z.enum([
  'QUEUED',
  'LOGGING_IN',
  'NEEDS_CAPTCHA_1',
  'NAVIGATING',
  'FILLING_FORM',
  'NEEDS_CAPTCHA_2',
  'READY',
  'ARMED',
  'BURST_CONTINUE',
  'PAYMENT_PAGE',
  'PAYMENT_PROVIDER',
  'UPI_SENT',
  'DONE',
  'FAILED',
  'ABORTED',
]);
export type SessionState = z.infer<typeof SessionStateSchema>;

export const BurstModeSchema = z.enum(['all_at_once', 'priority_waves']);
export type BurstMode = z.infer<typeof BurstModeSchema>;

export const WindowParkModeSchema = z.enum(['minimized', 'parked-normal']);
export type WindowParkMode = z.infer<typeof WindowParkModeSchema>;

export const PaymentProviderModeSchema = z.enum(['auto', 'redirect', 'iframe', 'popup']);
export type PaymentProviderMode = z.infer<typeof PaymentProviderModeSchema>;

export const BurstConfigSchema = z.object({
  mode: BurstModeSchema.default('all_at_once'),
  waveSize: z.number().int().min(1).max(100).default(50),
  waveDelayMs: z.number().int().min(0).max(5000).default(0),
  maxConcurrentPaymentRenders: z.number().int().min(1).max(100).default(50),
  closeTabOnUpiSent: z.boolean().default(false),
  windowParkMode: WindowParkModeSchema.default('minimized'),
  stagingConcurrency: z.number().int().min(1).max(15).default(4),
  shardsPerWorker: z.number().int().min(1).max(12).default(5),
  contextsPerShard: z.number().int().min(1).max(20).default(10),
  blockAssetsPostCaptcha: z.boolean().default(true),
  preconnectOrigins: z.array(z.string()).default([]),
});
export type BurstConfig = z.infer<typeof BurstConfigSchema>;

export const DEFAULT_BURST_CONFIG: BurstConfig = BurstConfigSchema.parse({});

export const SiteConfigSchema = z.object({
  paymentProviderMode: PaymentProviderModeSchema.default('auto'),
  requiresVerifyVpa: z.boolean().default(false),
  intermediateStepSelectors: z.array(z.string()).default([]),
  blockedUrlPatterns: z.array(z.string()).default([
    '*.png',
    '*.jpg',
    '*.jpeg',
    '*.webp',
    '*.gif',
    '*.svg',
    '*.woff',
    '*.woff2',
    '*.ttf',
    '*.mp4',
    '*.webm',
    '*google-analytics*',
    '*googletagmanager*',
    '*doubleclick*',
    '*facebook.net*',
  ]),
  /** Only honored by mock-site localhost benchmark runs; ignored by live adapter. */
  mockFastBenchmark: z.boolean().default(false),
});
export type SiteConfig = z.infer<typeof SiteConfigSchema>;

export const DEFAULT_SITE_CONFIG: SiteConfig = SiteConfigSchema.parse({});

export interface RunDto {
  id: string;
  name: string;
  adapterName: 'mock' | 'live';
  targetUrl: string;
  scheduledAt: string | null;
  status: RunStatus;
  burstConfig: BurstConfig;
  siteConfig: SiteConfig;
  createdAt: string;
  updatedAt: string;
}

export interface LoginDto {
  id: string;
  runId: string;
  label: string;
  username: string;
  hasPassword: boolean;
  upiId: string;
  priority: number;
  isBackup: boolean;
  assignedWorkerId: string | null;
  proxyUrl: string | null;
  notes: string | null;
  customerCount: number;
  createdAt: string;
}

export interface CustomerDto {
  id: string;
  runId: string;
  loginId: string | null;
  slotOrder: number | null;
  fullName: string;
  age: number;
  gender: Gender;
  idType: string;
  idNumberMasked: string;
  hasIdNumber: boolean;
  idNumberHash: string;
  idNumberValid?: boolean;
  phone: string | null;
  extraFields: Record<string, string>;
  createdAt: string;
}

export interface SessionRunDto {
  id: string;
  runId: string;
  loginId: string;
  loginLabel: string;
  username: string;
  upiId: string;
  priority: number;
  customerCount: number;
  workerId: string | null;
  shardId: number | null;
  state: SessionState;
  attemptCount: number;
  stagedAt: string | null;
  armedAt: string | null;
  tUnlockMs: number | null;
  tContinueMs: number | null;
  tPaymentPageMs: number | null;
  tProviderMs: number | null;
  tUpiSentMs: number | null;
  upiSubmittedFlag: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  updatedAt: string;
}

export interface WorkerInfoDto {
  id: string;
  hostname: string;
  ipAddress: string | null;
  shardsCount: number;
  contextsPerShard: number;
  status: 'ONLINE' | 'OFFLINE';
  ramFreeMb: number | null;
  cpuLoadPct: number | null;
  lastHeartbeatAt: string;
}

export interface DecryptedCustomerPayload {
  id: string;
  slotOrder: number;
  fullName: string;
  age: number;
  gender: string;
  idType: string;
  idNumber: string;
  phone: string | null;
  extraFields: Record<string, string>;
}

export interface DecryptedBatchPayload {
  sessionRunId: string;
  runId: string;
  loginId: string;
  label: string;
  username: string;
  password: string;
  upiId: string;
  priority: number;
  rankIndex: number;
  proxyUrl: string | null;
  customers: DecryptedCustomerPayload[];
}

export interface ValidationIssue {
  severity: 'error' | 'warning';
  code: string;
  entityType: 'run' | 'login' | 'customer';
  entityId?: string;
  field?: string;
  message: string;
}

export interface PreFlightValidationResult {
  valid: boolean;
  checkedAt: string;
  stats: {
    activeLogins: number;
    backupLogins: number;
    totalCustomers: number;
    assignedCustomers: number;
    unassignedCustomers: number;
    totalCapacity: number;
  };
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
}

export interface LatencyPercentiles {
  count: number;
  minMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
}

export interface RunReportDto {
  run: RunDto;
  generatedAt: string;
  countsByState: Record<string, number>;
  continueLatency: LatencyPercentiles; // tContinueMs - tUnlockMs
  totalBurstLatency: LatencyPercentiles; // tUpiSentMs - tUnlockMs
  sessions: SessionRunDto[];
}

export const LogLevelSchema = z.enum(['info', 'warn', 'error']);
export type LogLevel = z.infer<typeof LogLevelSchema>;

export const LogStageSchema = z.enum([
  'LOGIN',
  'NAVIGATE',
  'FORM',
  'ARM',
  'BURST',
  'PAYMENT',
  'SYSTEM',
]);
export type LogStage = z.infer<typeof LogStageSchema>;

export interface RunLogEntryDto {
  id: string;
  runId: string;
  sessionRunId: string | null;
  loginLabel: string | null;
  workerId: string | null;
  shardId: number | null;
  level: LogLevel;
  stage: LogStage;
  code: string | null;
  source: string | null;
  url: string | null;
  selector: string | null;
  stack: string | null;
  message: string;
  createdAt: string;
}
