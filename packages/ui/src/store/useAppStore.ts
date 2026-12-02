import { create } from 'zustand';
import {
  generateValidAadhaarFrom11Digits,
  type BurstConfig,
  type CoordinatorToUiMessage,
  type CustomerDto,
  type FocusQueueState,
  type Gender,
  type LoginDto,
  type PreFlightValidationResult,
  type RunDto,
  type RunLogEntryDto,
  type SessionRunDto,
  type SiteConfig,
  type WorkerInfoDto,
} from '@autobook/shared';
import { api, ApiError, type SystemCheckDto } from '@/api/client';
import {
  localStore,
  type LocalCustomerRecord,
  type LocalLoginRecord,
} from '@/api/localStore';

export type NavTab = 'intake' | 'assign' | 'runs' | 'live' | 'reports';
export type StorageBackend = 'local' | 'coordinator';

export interface ToastItem {
  id: string;
  level: 'info' | 'success' | 'error';
  title?: string;
  source?: string | null;
  selector?: string | null;
  url?: string | null;
  message: string;
  createdAt: number;
}

interface AppState {
  activeTab: NavTab;
  storageMode: StorageBackend;
  coordinatorAvailable: boolean;
  runs: RunDto[];
  selectedRunId: string | null;
  run: RunDto | null;
  logins: LoginDto[];
  customers: CustomerDto[];
  rawLocalCustomers: Record<string, LocalCustomerRecord>;
  rawLocalLogins: Record<string, LocalLoginRecord>;
  sessions: SessionRunDto[];
  logs: RunLogEntryDto[];
  workers: WorkerInfoDto[];
  focusQueues: Record<string, FocusQueueState>;
  systemCheck: SystemCheckDto | null;
  validation: PreFlightValidationResult | null;
  banner: {
    level: 'info' | 'success' | 'error';
    message: string;
    title?: string;
    source?: string | null;
    selector?: string | null;
    url?: string | null;
  } | null;
  toasts: ToastItem[];
  wsConnected: boolean;

  setActiveTab: (tab: NavTab) => void;
  setStorageMode: (mode: StorageBackend) => Promise<void>;
  setBanner: (banner: AppState['banner']) => void;
  dismissToast: (id: string) => void;
  clearLogs: () => Promise<void>;
  loadBootstrap: () => Promise<void>;
  selectRun: (runId: string) => Promise<void>;
  refreshSelectedRun: () => Promise<void>;
  runPreFlightCheck: () => Promise<PreFlightValidationResult | null>;

  // Unified data mutations (respect active storageMode: localStorage vs local Coordinator SQLite)
  createRun: (input: { name: string; adapterName: 'mock' | 'live'; targetUrl: string }) => Promise<RunDto>;
  updateRun: (
    runId: string,
    patch: Partial<{
      name: string;
      adapterName: 'mock' | 'live';
      targetUrl: string;
      burstConfig: Partial<BurstConfig>;
      siteConfig: Partial<SiteConfig>;
    }>
  ) => Promise<void>;
  deleteRun: (runId: string) => Promise<void>;

  createLogin: (input: {
    label: string;
    username: string;
    password: string;
    upiId: string;
    priority?: number;
    isBackup?: boolean;
    notes?: string | null;
  }) => Promise<void>;
  updateLogin: (
    loginId: string,
    patch: Partial<{ label: string; username: string; password: string; upiId: string; priority: number; isBackup: boolean }>
  ) => Promise<void>;
  deleteLogin: (loginId: string) => Promise<void>;

  createCustomer: (input: {
    loginId?: string | null;
    fullName: string;
    age: number;
    gender: Gender;
    idNumber: string;
    phone?: string | null;
  }) => Promise<void>;
  updateCustomer: (
    customerId: string,
    patch: Partial<{ loginId: string | null; fullName: string; age: number; gender: Gender; idNumber: string; phone: string | null }>
  ) => Promise<void>;
  deleteCustomer: (customerId: string) => Promise<void>;
  assignCustomer: (customerId: string, loginId: string | null) => Promise<void>;
  autoFillAssignments: () => Promise<{ assignedCount: number; remainingUnassigned: number }>;
  importFile: (kind: 'logins' | 'customers', file: File) => Promise<{ importedCount: number; skippedCount: number; errors: Array<{ rowNumber: number; message: string }> }>;
  seedDemoData: () => Promise<void>;
  purgePii: () => Promise<{ purgedLogins: number; purgedCustomers: number }>;
  syncLocalRunToCoordinator: () => Promise<void>;
  testLogin: (
    loginId: string
  ) => Promise<{
    ok: true;
    testId: string;
    workerId: string;
    adapterName: 'mock' | 'live';
    targetUrl: string;
    label: string;
  }>;

  connectWs: () => () => void;
}

export const useAppStore = create<AppState>((set, get) => ({
  activeTab: 'intake',
  storageMode: 'local',
  coordinatorAvailable: false,
  runs: [],
  selectedRunId: null,
  run: null,
  logins: [],
  customers: [],
  rawLocalCustomers: {},
  rawLocalLogins: {},
  sessions: [],
  logs: [],
  workers: [],
  focusQueues: {},
  systemCheck: null,
  validation: null,
  banner: null,
  toasts: [],
  wsConnected: false,

  setActiveTab: (tab) => set({ activeTab: tab }),
  setBanner: (banner) => {
    if (!banner) {
      set({ banner: null });
      return;
    }
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const toast: ToastItem = {
      id,
      level: banner.level,
      title: banner.title,
      source: banner.source,
      selector: banner.selector,
      url: banner.url,
      message: banner.message,
      createdAt: Date.now(),
    };
    set((s) => ({
      banner,
      toasts: [...s.toasts.slice(-3), toast],
      // In local mode also capture error/warn messages into the in-session log viewer
      logs:
        s.storageMode === 'local' && banner.level === 'error' && s.selectedRunId
          ? [
              {
                id,
                runId: s.selectedRunId,
                sessionRunId: null,
                loginLabel: null,
                workerId: 'local-browser',
                shardId: null,
                level: 'error',
                stage: 'SYSTEM',
                code: banner.title ?? 'UI_ERROR',
                source: banner.source ?? 'UI',
                url: banner.url ?? window.location.href,
                selector: banner.selector ?? null,
                stack: null,
                message: banner.message,
                createdAt: new Date().toISOString(),
              },
              ...s.logs.slice(0, 299),
            ]
          : s.logs,
    }));
    const ttl = banner.level === 'error' ? 9000 : 4000;
    setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    }, ttl);
  },

  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  clearLogs: async () => {
    const id = get().selectedRunId;
    if (get().storageMode === 'coordinator' && id) {
      await api.clearRunLogs(id);
    }
    set({ logs: [] });
  },

  setStorageMode: async (mode) => {
    if (mode === 'coordinator') {
      try {
        const sysRes = await api.getSystemCheck();
        set({ coordinatorAvailable: true, systemCheck: sysRes, workers: sysRes.workers });
      } catch {
        set({ coordinatorAvailable: false });
        get().setBanner({
          level: 'error',
          title: 'Coordinator Offline',
          message: 'Local Coordinator (127.0.0.1:4000) is not running. Start it with `npm.cmd start` or stay in Local mode.',
        });
        return;
      }
    }
    set({ storageMode: mode, selectedRunId: null, validation: null });
    await get().loadBootstrap();
  },

  loadBootstrap: async () => {
    // Probe whether local Coordinator is running (non-blocking)
    try {
      const sysRes = await api.getSystemCheck();
      set({ coordinatorAvailable: true, systemCheck: sysRes, workers: sysRes.workers });
    } catch {
      set({ coordinatorAvailable: false });
    }

    const mode = get().storageMode;
    if (mode === 'local') {
      const runs = localStore.listRuns();
      const currentId = get().selectedRunId;
      const nextId = currentId && runs.some((r) => r.id === currentId) ? currentId : runs[0]?.id ?? null;
      set({ runs, selectedRunId: nextId });
      if (nextId) await get().selectRun(nextId);
      return;
    }

    const runsRes = await api.listRuns();
    const currentId = get().selectedRunId;
    const nextId = currentId && runsRes.runs.some((r) => r.id === currentId) ? currentId : runsRes.runs[0]?.id ?? null;
    set({ runs: runsRes.runs, selectedRunId: nextId });
    if (nextId) {
      await get().selectRun(nextId);
    } else {
      set({ run: null, logins: [], customers: [], sessions: [], validation: null });
    }
  },

  selectRun: async (runId) => {
    if (get().storageMode === 'local') {
      const detail = localStore.getRunDetail(runId);
      set({
        selectedRunId: detail.run.id,
        run: detail.run,
        logins: detail.logins,
        customers: detail.customers,
        rawLocalCustomers: detail.rawCustomers,
        rawLocalLogins: detail.rawLogins,
        sessions: [],
        validation: null,
      });
      return;
    }

    const [detail, logsRes] = await Promise.all([
      api.getRunDetail(runId),
      api.getRunLogs(runId).catch(() => ({ logs: [] as RunLogEntryDto[] })),
    ]);
    set({
      selectedRunId: runId,
      run: detail.run,
      logins: detail.logins,
      customers: detail.customers,
      rawLocalCustomers: {},
      rawLocalLogins: {},
      sessions: detail.sessions,
      logs: logsRes.logs,
      validation: null,
    });
  },

  refreshSelectedRun: async () => {
    const id = get().selectedRunId;
    if (get().storageMode === 'local') {
      const runs = localStore.listRuns();
      set({ runs });
      const targetId = id && runs.some((r) => r.id === id) ? id : runs[0]?.id;
      if (targetId) {
        const detail = localStore.getRunDetail(targetId);
        set({
          selectedRunId: detail.run.id,
          run: detail.run,
          logins: detail.logins,
          customers: detail.customers,
          rawLocalCustomers: detail.rawCustomers,
          rawLocalLogins: detail.rawLogins,
        });
      }
      return;
    }

    const runsRes = await api.listRuns();
    set({ runs: runsRes.runs });
    if (id) {
      const [detail, logsRes] = await Promise.all([
        api.getRunDetail(id),
        api.getRunLogs(id).catch(() => ({ logs: get().logs })),
      ]);
      set({
        run: detail.run,
        logins: detail.logins,
        customers: detail.customers,
        sessions: detail.sessions,
        logs: logsRes.logs,
      });
    }
  },

  runPreFlightCheck: async () => {
    const id = get().selectedRunId;
    if (!id) return null;
    if (get().storageMode === 'local') {
      const validation = localStore.validateRun(id);
      set({ validation });
      return validation;
    }
    const { validation } = await api.validateRun(id);
    set({ validation });
    return validation;
  },

  createRun: async (input) => {
    if (get().storageMode === 'local') {
      const created = localStore.createRun(input);
      await get().loadBootstrap();
      await get().selectRun(created.id);
      return created;
    }
    const { run } = await api.createRun(input);
    await get().loadBootstrap();
    await get().selectRun(run.id);
    return run;
  },

  updateRun: async (runId, patch) => {
    if (get().storageMode === 'local') {
      localStore.updateRun(runId, patch);
    } else {
      await api.updateRun(runId, patch);
    }
    await get().refreshSelectedRun();
  },

  deleteRun: async (runId) => {
    if (get().storageMode === 'local') {
      localStore.deleteRun(runId);
    } else {
      await api.deleteRun(runId);
    }
    await get().loadBootstrap();
  },

  createLogin: async (input) => {
    const runId = get().selectedRunId;
    if (!runId) throw new Error('No active run selected.');
    if (get().storageMode === 'local') {
      localStore.createLogin(runId, input);
    } else {
      await api.createLogin(runId, input);
    }
    await get().refreshSelectedRun();
  },

  updateLogin: async (loginId, patch) => {
    const runId = get().selectedRunId;
    if (!runId) return;
    if (get().storageMode === 'local') {
      localStore.updateLogin(loginId, patch);
    } else {
      await api.updateLogin(runId, loginId, patch);
    }
    await get().refreshSelectedRun();
  },

  deleteLogin: async (loginId) => {
    const runId = get().selectedRunId;
    if (!runId) return;
    if (get().storageMode === 'local') {
      localStore.deleteLogin(loginId);
    } else {
      await api.deleteLogin(runId, loginId);
    }
    await get().refreshSelectedRun();
  },

  createCustomer: async (input) => {
    const runId = get().selectedRunId;
    if (!runId) throw new Error('No active run selected.');
    if (get().storageMode === 'local') {
      localStore.createCustomer(runId, input);
    } else {
      await api.createCustomer(runId, { ...input, idType: 'AADHAAR' });
    }
    await get().refreshSelectedRun();
  },

  updateCustomer: async (customerId, patch) => {
    const runId = get().selectedRunId;
    if (!runId) return;
    if (get().storageMode === 'local') {
      localStore.updateCustomer(customerId, patch);
    } else {
      await api.updateCustomer(runId, customerId, { ...patch, idType: 'AADHAAR' });
    }
    await get().refreshSelectedRun();
  },

  deleteCustomer: async (customerId) => {
    const runId = get().selectedRunId;
    if (!runId) return;
    if (get().storageMode === 'local') {
      localStore.deleteCustomer(customerId);
    } else {
      await api.deleteCustomer(runId, customerId);
    }
    await get().refreshSelectedRun();
  },

  assignCustomer: async (customerId, loginId) => {
    const runId = get().selectedRunId;
    if (!runId) return;
    if (get().storageMode === 'local') {
      localStore.assignCustomer(customerId, loginId);
    } else {
      await api.assignCustomer(runId, customerId, loginId);
    }
    await get().refreshSelectedRun();
  },

  autoFillAssignments: async () => {
    const runId = get().selectedRunId;
    if (!runId) return { assignedCount: 0, remainingUnassigned: 0 };
    const res =
      get().storageMode === 'local'
        ? localStore.autoFillUnassigned(runId)
        : await api.autoFillAssignments(runId);
    await get().refreshSelectedRun();
    return res;
  },

  importFile: async (kind, file) => {
    const runId = get().selectedRunId;
    if (!runId) throw new Error('No active run selected.');
    if (get().storageMode === 'local') {
      const text = await file.text();
      if (!file.name.toLowerCase().endsWith('.csv')) {
        throw new Error('In Local Browser Storage mode, upload a .csv file (switch to Coordinator SQLite for .xlsx files).');
      }
      const summary = localStore.importCsv(runId, kind, text);
      await get().refreshSelectedRun();
      return summary;
    }
    const { summary } = await api.importFile(runId, kind, file);
    await get().refreshSelectedRun();
    return summary;
  },

  seedDemoData: async () => {
    const runId = get().selectedRunId;
    if (!runId) return;
    if (get().storageMode === 'local') {
      localStore.seedDemoData(runId);
      await get().refreshSelectedRun();
      return;
    }
    const { logins, customers } = localStore.getRawSnapshotForSync(localStore.listRuns()[0].id);
    if (logins.length === 0 && customers.length === 0) {
      // Seed cleanly via API directly
      const created = [];
      for (let i = 1; i <= 6; i += 1) {
        const pad = String(i).padStart(2, '0');
        const { login } = await api.createLogin(runId, {
          label: `Batch-${pad}`,
          username: `demo_user_${pad}`,
          password: `DemoPass@${pad}`,
          upiId: `batch${pad}@okhdfcbank`,
          priority: i,
        });
        created.push(login);
      }
      await api.createLogin(runId, {
        label: 'Backup-01',
        username: 'backup_user_01',
        password: 'BackupPass@01',
        upiId: 'backup01@ybl',
        priority: 99,
        isBackup: true,
      });
      const genders: Gender[] = ['M', 'F', 'M', 'T'];
      for (let i = 0; i < 20; i += 1) {
        const b = Math.floor(i / 4);
        await api.createCustomer(runId, {
          loginId: b < 4 ? created[b].id : null,
          fullName: `Demo Customer ${String(i + 1).padStart(2, '0')}`,
          age: 22 + ((i * 3) % 40),
          gender: genders[i % genders.length],
          idType: 'AADHAAR',
          idNumber: generateValidAadhaarFrom11Digits(`2345678${String(2000 + i).slice(-4)}`),
          phone: `98765${String(10000 + i).slice(-5)}`,
        });
      }
    }
    await get().refreshSelectedRun();
  },

  purgePii: async () => {
    const runId = get().selectedRunId;
    if (!runId) return { purgedLogins: 0, purgedCustomers: 0 };
    const res =
      get().storageMode === 'local'
        ? localStore.purgeRunPii(runId)
        : await api.purgeRunPii(runId);
    await get().refreshSelectedRun();
    return res;
  },

  syncLocalRunToCoordinator: async () => {
    const runId = get().selectedRunId;
    if (!runId || !get().coordinatorAvailable) {
      throw new Error('Local Coordinator (127.0.0.1:4000) must be online to sync.');
    }
    const snap = localStore.getRawSnapshotForSync(runId);
    if (!snap.run) throw new Error('Local run not found.');

    const { run: created } = await api.createRun({
      name: `${snap.run.name} (Synced)`,
      adapterName: snap.run.adapterName,
      targetUrl: snap.run.targetUrl,
      burstConfig: snap.run.burstConfig,
      siteConfig: snap.run.siteConfig,
    });

    const loginIdMap = new Map<string, string>();
    for (const l of snap.logins) {
      const { login } = await api.createLogin(created.id, {
        label: l.label,
        username: l.username,
        password: l.password || 'placeholder',
        upiId: l.upiId,
        priority: l.priority,
        isBackup: l.isBackup,
        notes: l.notes,
      });
      loginIdMap.set(l.id, login.id);
    }

    for (const c of snap.customers) {
      await api.createCustomer(created.id, {
        loginId: c.loginId ? loginIdMap.get(c.loginId) ?? null : null,
        fullName: c.fullName,
        age: c.age,
        gender: c.gender,
        idType: 'AADHAAR',
        idNumber: c.idNumber,
        phone: c.phone,
      });
    }

    set({ storageMode: 'coordinator', selectedRunId: created.id });
    await get().loadBootstrap();
    await get().selectRun(created.id);
  },

  testLogin: async (loginId) => {
    const state = get();
    const run = state.run;
    const login = state.logins.find((l) => l.id === loginId);
    if (!run || !login) {
      throw new ApiError('Selected login account was not found.', {
        status: 404,
        code: 'LOGIN_NOT_FOUND',
        source: 'useAppStore.testLogin',
      });
    }

    // Probe Coordinator live so Test Login works even if npm.cmd start was launched after UI loaded
    let sysCheck = state.systemCheck;
    try {
      sysCheck = await api.getSystemCheck();
      set({ coordinatorAvailable: true, systemCheck: sysCheck, workers: sysCheck.workers });
    } catch {
      set({ coordinatorAvailable: false });
      throw new ApiError(
        'Coordinator (127.0.0.1:4000) is offline. Run `npm.cmd start` in the project folder to launch Coordinator + Worker, then click Test Login again.',
        {
          status: 503,
          code: 'COORDINATOR_OFFLINE',
          source: 'useAppStore.testLogin',
        }
      );
    }

    const liveEnvUrl = (sysCheck.liveLoginUrl ?? '').trim();
    const useLive =
      run.adapterName === 'live' ||
      (Boolean(liveEnvUrl) && run.targetUrl.trim() === 'http://127.0.0.1:4100');
    const adapterName: 'mock' | 'live' = useLive ? 'live' : 'mock';
    const targetUrl = useLive
      ? (run.adapterName === 'live' && run.targetUrl.trim() ? run.targetUrl.trim() : liveEnvUrl)
      : run.targetUrl.trim() || 'http://127.0.0.1:4100';

    const customerCount = Math.min(4, Math.max(1, login.customerCount || 1));

    if (state.storageMode === 'local') {
      const raw = state.rawLocalLogins[loginId];
      if (!raw?.username || !raw?.password) {
        throw new ApiError(
          `Login "${login.label}" is missing a saved password. Edit the login and save its password first.`,
          {
            status: 400,
            code: 'LOGIN_PASSWORD_MISSING',
            source: 'useAppStore.testLogin',
          }
        );
      }
      return api.testLogin({
        runId: run.id,
        label: raw.label,
        username: raw.username,
        password: raw.password,
        customerCount,
        adapterName,
        targetUrl,
        siteConfig: run.siteConfig,
      });
    }

    return api.testLogin({
      runId: run.id,
      loginId: login.id,
      label: login.label,
      customerCount,
      adapterName,
      targetUrl,
      siteConfig: run.siteConfig,
    });
  },

  connectWs: () => {
    let closed = false;
    let ws: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const open = () => {
      if (closed) return;
      // Do not open/retry WebSocket when running standalone in Local mode without Coordinator
      if (!get().coordinatorAvailable && get().storageMode === 'local') {
        return;
      }
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${protocol}//${window.location.host}/ws/ui`);

      ws.onopen = () => {
        set({ wsConnected: true, coordinatorAvailable: true });
      };
      ws.onclose = () => {
        set({ wsConnected: false });
        if (!closed && (get().storageMode === 'coordinator' || get().coordinatorAvailable)) {
          retryTimer = setTimeout(open, 4000);
        }
      };
      ws.onerror = () => {
        // Silently stay in Local Browser Storage mode if Coordinator isn't running
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as CoordinatorToUiMessage;
          if (msg.type === 'WORKERS_UPDATED') {
            set({ workers: msg.workers as WorkerInfoDto[] });
          } else if (msg.type === 'FOCUS_QUEUE_UPDATED') {
            set((s) => ({
              focusQueues: { ...s.focusQueues, [msg.queue.workerId]: msg.queue },
            }));
          } else if (msg.type === 'RUN_UPDATED') {
            const current = get().run;
            if (get().storageMode === 'coordinator' && current && current.id === msg.runId) {
              set({ run: { ...current, status: msg.status as RunDto['status'] } });
              void get().refreshSelectedRun();
            }
          } else if (msg.type === 'SESSIONS_BATCH') {
            if (get().storageMode !== 'coordinator' || msg.runId !== get().selectedRunId) return;
            const byId = new Map(msg.updates.map((u) => [u.sessionRunId, u]));
            set((s) => ({
              sessions: s.sessions.map((sess) => {
                const u = byId.get(sess.id);
                if (!u) return sess;
                return {
                  ...sess,
                  workerId: u.workerId ?? sess.workerId,
                  shardId: u.shardId ?? sess.shardId,
                  state: u.state,
                  attemptCount: u.attemptCount ?? sess.attemptCount,
                  tUnlockMs: u.tUnlockMs ?? sess.tUnlockMs,
                  tContinueMs: u.tContinueMs ?? sess.tContinueMs,
                  tPaymentPageMs: u.tPaymentPageMs ?? sess.tPaymentPageMs,
                  tProviderMs: u.tProviderMs ?? sess.tProviderMs,
                  tUpiSentMs: u.tUpiSentMs ?? sess.tUpiSentMs,
                  upiSubmittedFlag: u.upiSubmittedFlag ?? sess.upiSubmittedFlag,
                  errorCode: u.errorCode !== undefined ? u.errorCode : sess.errorCode,
                  errorMessage: u.errorMessage !== undefined ? u.errorMessage : sess.errorMessage,
                };
              }),
            }));
          } else if (msg.type === 'LOGS_BATCH') {
            if (msg.runId !== get().selectedRunId) return;
            set((s) => ({
              logs: [...msg.logs.slice().reverse(), ...s.logs].slice(0, 500),
            }));
          } else if (msg.type === 'ALERT') {
            get().setBanner({
              level: msg.level === 'error' ? 'error' : msg.level === 'success' ? 'success' : 'info',
              title: msg.title,
              source: msg.source,
              selector: msg.selector,
              url: msg.url,
              message: msg.message,
            });
          }
        } catch {
          // ignore malformed WS frame
        }
      };
    };

    open();
    return () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      ws?.close();
    };
  },
}));
