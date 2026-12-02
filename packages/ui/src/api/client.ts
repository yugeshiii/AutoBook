import type {
  BurstConfig,
  CustomerDto,
  LogLevel,
  LoginDto,
  PreFlightValidationResult,
  RunDto,
  RunLogEntryDto,
  RunReportDto,
  SessionRunDto,
  SiteConfig,
  WorkerInfoDto,
} from '@autobook/shared';

export interface SystemCheckDto {
  hostname: string;
  platform: string;
  cpuModel: string;
  cpuThreads: number;
  totalRamMb: number;
  freeRamMb: number;
  liveLoginUrl?: string;
  workers: WorkerInfoDto[];
}

export interface RunDetailDto {
  run: RunDto;
  logins: LoginDto[];
  customers: CustomerDto[];
  sessions: SessionRunDto[];
}

export interface ImportSummaryDto {
  importedCount: number;
  skippedCount: number;
  errors: Array<{ rowNumber: number; message: string }>;
}

export class ApiError extends Error {
  readonly code?: string;
  readonly stage?: string;
  readonly source?: string | null;
  readonly selector?: string | null;
  readonly url?: string | null;
  readonly status: number;

  constructor(
    message: string,
    opts: {
      status: number;
      code?: string;
      stage?: string;
      source?: string | null;
      selector?: string | null;
      url?: string | null;
    }
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = opts.status;
    this.code = opts.code;
    this.stage = opts.stage;
    this.source = opts.source;
    this.selector = opts.selector;
    this.url = opts.url;
  }
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      data = { message: text };
    }
  }
  if (!res.ok) {
    throw new ApiError(
      String(data.message || data.error || `HTTP ${res.status}`),
      {
        status: res.status,
        code: typeof data.code === 'string' ? data.code : typeof data.error === 'string' ? data.error : undefined,
        stage: typeof data.stage === 'string' ? data.stage : undefined,
        source: typeof data.source === 'string' ? data.source : null,
        selector: typeof data.selector === 'string' ? data.selector : null,
        url: typeof data.url === 'string' ? data.url : null,
      }
    );
  }
  return data as T;
}

export const api = {
  getSystemCheck: () => req<SystemCheckDto>('/api/system-check'),
  listRuns: () => req<{ runs: RunDto[] }>('/api/runs'),
  getRunDetail: (runId: string) => req<RunDetailDto>(`/api/runs/${runId}`),
  createRun: (body: {
    name: string;
    adapterName: 'mock' | 'live';
    targetUrl: string;
    scheduledAt?: string | null;
    burstConfig?: Partial<BurstConfig>;
    siteConfig?: Partial<SiteConfig>;
  }) => req<{ run: RunDto }>('/api/runs', { method: 'POST', body: JSON.stringify(body) }),
  updateRun: (
    runId: string,
    body: {
      name?: string;
      adapterName?: 'mock' | 'live';
      targetUrl?: string;
      scheduledAt?: string | null;
      burstConfig?: Partial<BurstConfig>;
      siteConfig?: Partial<SiteConfig>;
    }
  ) => req<{ run: RunDto }>(`/api/runs/${runId}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteRun: (runId: string) => req<{ deleted: boolean }>(`/api/runs/${runId}`, { method: 'DELETE' }),
  validateRun: (runId: string) =>
    req<{ validation: PreFlightValidationResult }>(`/api/runs/${runId}/validate`, { method: 'POST' }),
  purgeRunPii: (runId: string) =>
    req<{ ok: boolean; purgedLogins: number; purgedCustomers: number }>(`/api/runs/${runId}/purge-pii`, {
      method: 'POST',
    }),

  createLogin: (
    runId: string,
    body: {
      label: string;
      username: string;
      password: string;
      upiId: string;
      priority?: number;
      isBackup?: boolean;
      proxyUrl?: string | null;
      notes?: string | null;
    }
  ) => req<{ login: LoginDto }>(`/api/runs/${runId}/logins`, { method: 'POST', body: JSON.stringify(body) }),
  updateLogin: (
    runId: string,
    loginId: string,
    body: {
      label?: string;
      username?: string;
      password?: string;
      upiId?: string;
      priority?: number;
      isBackup?: boolean;
      proxyUrl?: string | null;
      notes?: string | null;
    }
  ) => req<{ login: LoginDto }>(`/api/runs/${runId}/logins/${loginId}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteLogin: (runId: string, loginId: string) =>
    req<{ deleted: boolean }>(`/api/runs/${runId}/logins/${loginId}`, { method: 'DELETE' }),
  getLoginPassword: (runId: string, loginId: string) =>
    req<{ password: string }>(`/api/runs/${runId}/logins/${loginId}/password`),

  createCustomer: (
    runId: string,
    body: {
      loginId?: string | null;
      fullName: string;
      age: number;
      gender: string;
      idType: string;
      idNumber: string;
      phone?: string | null;
    }
  ) => req<{ customer: CustomerDto }>(`/api/runs/${runId}/customers`, { method: 'POST', body: JSON.stringify(body) }),
  updateCustomer: (
    runId: string,
    customerId: string,
    body: {
      loginId?: string | null;
      fullName?: string;
      age?: number;
      gender?: string;
      idType?: string;
      idNumber?: string;
      phone?: string | null;
    }
  ) =>
    req<{ customer: CustomerDto }>(`/api/runs/${runId}/customers/${customerId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteCustomer: (runId: string, customerId: string) =>
    req<{ deleted: boolean }>(`/api/runs/${runId}/customers/${customerId}`, { method: 'DELETE' }),

  assignCustomer: (runId: string, customerId: string, loginId: string | null) =>
    req<{ customer: CustomerDto }>(`/api/runs/${runId}/assignments`, {
      method: 'POST',
      body: JSON.stringify({ customerId, loginId }),
    }),
  autoFillAssignments: (runId: string) =>
    req<{ assignedCount: number; remainingUnassigned: number }>(`/api/runs/${runId}/assignments/auto-fill`, {
      method: 'POST',
    }),

  importFile: async (runId: string, kind: 'logins' | 'customers', file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return req<{ summary: ImportSummaryDto }>(`/api/runs/${runId}/import/${kind}`, {
      method: 'POST',
      body: fd,
    });
  },

  startStaging: (runId: string) =>
    req<{ assignedBatches: number; workersUsed: string[] }>(`/api/runs/${runId}/start-staging`, {
      method: 'POST',
    }),
  testLogin: (body: {
    runId?: string;
    loginId?: string;
    label?: string;
    username?: string;
    password?: string;
    customerCount?: number;
    adapterName?: 'mock' | 'live';
    targetUrl?: string;
    siteConfig?: Partial<SiteConfig>;
  }) =>
    req<{
      ok: true;
      testId: string;
      workerId: string;
      adapterName: 'mock' | 'live';
      targetUrl: string;
      label: string;
    }>('/api/test-login', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  armRun: (runId: string) => req<{ workersArmed: string[] }>(`/api/runs/${runId}/arm`, { method: 'POST' }),
  abortRun: (runId: string) => req<{ ok: boolean }>(`/api/runs/${runId}/abort`, { method: 'POST' }),
  focusSession: (runId: string, sessionId: string) =>
    req<{ ok: boolean }>(`/api/runs/${runId}/sessions/${sessionId}/focus`, { method: 'POST' }),
  retrySession: (runId: string, sessionId: string) =>
    req<{ ok: boolean }>(`/api/runs/${runId}/sessions/${sessionId}/retry`, { method: 'POST' }),
  swapBackupLogin: (runId: string, sessionId: string, backupLoginId?: string) =>
    req<{ ok: boolean; label: string; username: string }>(`/api/runs/${runId}/sessions/${sessionId}/swap-backup`, {
      method: 'POST',
      body: JSON.stringify({ backupLoginId }),
    }),
  getReport: (runId: string) => req<{ report: RunReportDto }>(`/api/runs/${runId}/report`),
  getRunLogs: (runId: string, level?: LogLevel | 'all') =>
    req<{ logs: RunLogEntryDto[] }>(
      `/api/runs/${runId}/logs${level && level !== 'all' ? `?level=${level}` : ''}`
    ),
  clearRunLogs: (runId: string) =>
    req<{ ok: boolean; cleared: number }>(`/api/runs/${runId}/logs`, { method: 'DELETE' }),
};
