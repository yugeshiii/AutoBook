import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
} from 'playwright';
import {
  extractErrorMeta,
  type BurstConfig,
  type DecryptedBatchPayload,
  type HostToShardMessage,
  type LogLevel,
  type LogStage,
  type SessionLogPayload,
  type SessionState,
  type SessionTelemetryUpdate,
  type ShardToHostMessage,
  type SiteConfig,
} from '@autobook/shared';
import { MockSiteAdapter } from '../adapters/mock-site.adapter.js';
import { LiveSiteAdapter } from '../adapters/live-site.adapter.js';
import type { FocusHelper, SiteAdapter } from '../adapters/types.js';
import {
  CHROMIUM_PERF_ARGS,
  enableNativeAssetBlocking,
  injectPreconnectLinks,
  setWindowPresentation,
  type ArmedContinueHandle,
} from '../cdp/fast-paths.js';
import { AsyncSemaphore, BurstController } from './burst-controller.js';

interface ManagedSession {
  batch: DecryptedBatchPayload;
  context: BrowserContext | null;
  page: Page | null;
  cdp: CDPSession | null;
  state: SessionState;
  attemptCount: number;
  upiSubmittedFlag: boolean;
  armedHandle: ArmedContinueHandle | null;
  aborted: boolean;
  tUnlockMs: number | null;
  tContinueMs: number | null;
  tPaymentPageMs: number | null;
  tProviderMs: number | null;
  tUpiSentMs: number | null;
}

const shardId = Number(process.env.SHARD_ID ?? 0);
const workerId = process.env.WORKER_ID ?? 'pc-primary';
const headlessMode = process.env.AUTOBOOK_HEADLESS === '1';

let browser: Browser | null = null;
let currentRunId: string | null = null;
let currentTargetUrl = '';
let currentBurstConfig: BurstConfig | null = null;
let currentSiteConfig: SiteConfig | null = null;
let currentAdapter: SiteAdapter = new MockSiteAdapter();
let burstController: BurstController | null = null;

const sessions = new Map<string, ManagedSession>();
const testLoginContexts = new Set<BrowserContext>();
const focusWaiters = new Map<string, () => void>();
const pendingTelemetry: SessionTelemetryUpdate[] = [];
let telemetryTimer: NodeJS.Timeout | null = null;
let burstActive = false;

function sendToHost(msg: ShardToHostMessage): void {
  if (typeof process.send === 'function') {
    process.send(msg);
  }
}

function emitLog(
  managed: ManagedSession,
  level: LogLevel,
  stage: LogStage,
  code: string | null,
  message: string,
  meta?: { source?: string | null; url?: string | null; selector?: string | null; stack?: string | null }
): void {
  const entry: SessionLogPayload = {
    runId: managed.batch.runId,
    sessionRunId: managed.batch.sessionRunId,
    loginLabel: managed.batch.label,
    workerId,
    shardId,
    level,
    stage,
    code,
    source: meta?.source ?? null,
    url: meta?.url ?? null,
    selector: meta?.selector ?? null,
    stack: meta?.stack ?? null,
    message,
    timestamp: Date.now(),
  };
  sendToHost({ type: 'SHARD_LOG_BATCH', shardId, logs: [entry] });
}

function recordFailure(
  managed: ManagedSession,
  err: unknown,
  fallback: { code: string; stage: LogStage; source: string }
): void {
  const currentUrl = managed.page ? managed.page.url() : null;
  const meta = extractErrorMeta(err, { ...fallback, url: currentUrl });
  emitLog(managed, 'error', meta.stage, meta.code, meta.message, {
    source: meta.source,
    url: meta.url,
    selector: meta.selector,
    stack: meta.stack,
  });
  emitState(managed, 'FAILED', { errorCode: meta.code, errorMessage: meta.message });
}

function flushTelemetry(): void {
  if (pendingTelemetry.length === 0) return;
  const batch = pendingTelemetry.splice(0, pendingTelemetry.length);
  sendToHost({ type: 'SHARD_STATE_BATCH', shardId, updates: batch });
}

function emitState(
  managed: ManagedSession,
  state: SessionState,
  extra: Partial<Pick<SessionTelemetryUpdate, 'errorCode' | 'errorMessage'>> = {}
): void {
  managed.state = state;
  const update: SessionTelemetryUpdate = {
    sessionRunId: managed.batch.sessionRunId,
    runId: managed.batch.runId,
    loginId: managed.batch.loginId,
    workerId,
    shardId,
    state,
    attemptCount: managed.attemptCount,
    tUnlockMs: managed.tUnlockMs,
    tContinueMs: managed.tContinueMs,
    tPaymentPageMs: managed.tPaymentPageMs,
    tProviderMs: managed.tProviderMs,
    tUpiSentMs: managed.tUpiSentMs,
    upiSubmittedFlag: managed.upiSubmittedFlag,
    errorCode: extra.errorCode ?? null,
    errorMessage: extra.errorMessage ?? null,
    timestamp: Date.now(),
  };

  pendingTelemetry.push(update);
  if (!burstActive) {
    flushTelemetry();
    return;
  }
  if (!telemetryTimer) {
    telemetryTimer = setTimeout(() => {
      telemetryTimer = null;
      flushTelemetry();
    }, 250);
  }
}

async function ensureBrowser(): Promise<Browser> {
  if (browser && browser.isConnected()) return browser;
  browser = await chromium.launch({
    headless: headlessMode,
    args: CHROMIUM_PERF_ARGS,
  });
  return browser;
}

async function closeSessionContext(managed: ManagedSession): Promise<void> {
  try {
    await managed.cdp?.detach();
  } catch {
    // ignore
  }
  try {
    await managed.context?.close();
  } catch {
    // ignore
  }
  managed.cdp = null;
  managed.page = null;
  managed.context = null;
  managed.armedHandle = null;
}

function makeFocusHelper(managed: ManagedSession): FocusHelper {
  return {
    async withFocus<T>(stage: 'CAPTCHA_1' | 'CAPTCHA_2', fn: () => Promise<T>): Promise<T> {
      const targetState: SessionState = stage === 'CAPTCHA_1' ? 'NEEDS_CAPTCHA_1' : 'NEEDS_CAPTCHA_2';
      emitState(managed, targetState);

      await new Promise<void>((resolve) => {
        focusWaiters.set(managed.batch.sessionRunId, resolve);
        sendToHost({
          type: 'FOCUS_REQUEST',
          shardId,
          sessionRunId: managed.batch.sessionRunId,
          label: managed.batch.label,
          stage,
        });
      });

      if (managed.page && managed.cdp) {
        await setWindowPresentation(managed.page, managed.cdp, 'front');
      }

      try {
        return await fn();
      } finally {
        if (managed.page && managed.cdp && currentBurstConfig) {
          await setWindowPresentation(managed.page, managed.cdp, currentBurstConfig.windowParkMode);
        }
        sendToHost({
          type: 'FOCUS_RELEASED',
          shardId,
          sessionRunId: managed.batch.sessionRunId,
        });
      }
    },
  };
}

async function stageSingleSession(managed: ManagedSession): Promise<void> {
  if (!currentBurstConfig || !currentSiteConfig) return;
  managed.aborted = false;
  managed.attemptCount += 1;
  managed.tUnlockMs = null;
  managed.tContinueMs = null;
  managed.tPaymentPageMs = null;
  managed.tProviderMs = null;
  managed.tUpiSentMs = null;

  await closeSessionContext(managed);

  try {
    const b = await ensureBrowser();
    const contextOptions: Parameters<Browser['newContext']>[0] = {
      viewport: headlessMode ? { width: 1440, height: 900 } : null,
    };
    if (managed.batch.proxyUrl) {
      contextOptions.proxy = { server: managed.batch.proxyUrl };
    }
    const context = await b.newContext(contextOptions);
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);

    managed.context = context;
    managed.page = page;
    managed.cdp = cdp;

    // Park newly opened window immediately until CAPTCHA focus is needed
    await setWindowPresentation(page, cdp, currentBurstConfig.windowParkMode);

    const focus = makeFocusHelper(managed);

    emitState(managed, 'LOGGING_IN');
    emitLog(managed, 'info', 'LOGIN', 'LOGIN_START', `Loading login page for ${managed.batch.username}`, {
      source: 'ShardProcess.stageSingleSession',
      url: currentTargetUrl,
    });
    try {
      await currentAdapter.login(page, currentTargetUrl, managed.batch, currentSiteConfig, focus);
    } catch (err) {
      if (managed.aborted) {
        emitState(managed, 'ABORTED');
        return;
      }
      recordFailure(managed, err, {
        code: 'LOGIN_ERROR',
        stage: 'LOGIN',
        source: `${currentAdapter.name}Adapter.login`,
      });
      return;
    }
    if (managed.aborted) return;
    emitLog(managed, 'info', 'LOGIN', 'LOGIN_OK', `Login succeeded for ${managed.batch.username}`, {
      source: 'ShardProcess.stageSingleSession',
      url: page.url(),
    });

    emitState(managed, 'NAVIGATING');
    await currentAdapter.navigateIntermediateSteps(page, managed.batch, currentSiteConfig);
    if (managed.aborted) return;

    emitState(managed, 'FILLING_FORM');
    await currentAdapter.fillCustomerForm(page, managed.batch, currentSiteConfig, focus);
    if (managed.aborted) return;

    emitLog(managed, 'info', 'FORM', 'SESSION_READY', `All ${managed.batch.customers.length} customer(s) staged and READY`, {
      source: 'ShardProcess.stageSingleSession',
      url: page.url(),
    });
    emitState(managed, 'READY');
  } catch (err) {
    if (managed.aborted) {
      emitState(managed, 'ABORTED');
      return;
    }
    recordFailure(managed, err, {
      code: 'STAGING_ERROR',
      stage: managed.state === 'NAVIGATING' ? 'NAVIGATE' : managed.state === 'FILLING_FORM' ? 'FORM' : 'SYSTEM',
      source: 'ShardProcess.stageSingleSession',
    });
  }
}

async function executeBurstForSession(managed: ManagedSession): Promise<void> {
  if (
    managed.aborted ||
    !managed.page ||
    !managed.context ||
    !managed.armedHandle ||
    !currentBurstConfig ||
    !currentSiteConfig ||
    !burstController
  ) {
    return;
  }

  managed.tUnlockMs = Date.now();
  const waveDelay = burstController.computeWaveDelayMs(managed.batch.rankIndex);
  if (waveDelay > 0) {
    await new Promise((r) => setTimeout(r, waveDelay));
  }
  if (managed.aborted) return;

  try {
    managed.tContinueMs = Date.now();
    emitState(managed, 'BURST_CONTINUE');
    await managed.armedHandle.dispatchContinueClick();

    await burstController.withPaymentSlot(async () => {
      if (managed.aborted || !managed.context || !managed.page || !currentSiteConfig) return;

      await currentAdapter.executePaymentFlow(
        managed.context,
        managed.page,
        managed.batch,
        currentSiteConfig,
        (milestone) => {
          const now = Date.now();
          if (milestone === 'PAYMENT_PAGE') {
            managed.tPaymentPageMs = now;
            emitState(managed, 'PAYMENT_PAGE');
          } else if (milestone === 'PAYMENT_PROVIDER') {
            managed.tProviderMs = now;
            emitState(managed, 'PAYMENT_PROVIDER');
          } else if (milestone === 'UPI_SENT') {
            managed.tUpiSentMs = now;
            emitState(managed, 'UPI_SENT');
          }
        },
        () => {
          // Hard idempotency lock: never retry payment submission once latched
          managed.upiSubmittedFlag = true;
        }
      );
    });

    emitState(managed, 'DONE');

    if (currentBurstConfig.closeTabOnUpiSent) {
      await closeSessionContext(managed);
    }
  } catch (err) {
    if (managed.aborted) {
      emitState(managed, 'ABORTED');
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    const code = msg.includes('SOLD_OUT')
      ? 'SOLD_OUT'
      : msg.includes('429')
        ? 'HTTP_429'
        : 'BURST_ERROR';
    recordFailure(managed, err, {
      code,
      stage: managed.state === 'PAYMENT_PAGE' || managed.state === 'PAYMENT_PROVIDER' ? 'PAYMENT' : 'BURST',
      source: 'ShardProcess.executeBurstForSession',
    });
    if (msg.includes('SOLD_OUT')) {
      await closeSessionContext(managed);
    }
  }
}

async function handleArmShard(burstConfig: BurstConfig, siteConfig: SiteConfig): Promise<void> {
  currentBurstConfig = burstConfig;
  currentSiteConfig = siteConfig;
  burstActive = true;
  if (!burstController) {
    burstController = new BurstController(burstConfig);
  } else {
    burstController.updateConfig(burstConfig);
  }

  const readySessions = [...sessions.values()].filter((s) => s.state === 'READY' && s.page && s.cdp);

  await Promise.allSettled(
    readySessions.map(async (managed) => {
      try {
        if (!managed.page || !managed.cdp) return;

        // 1. Activate native C++ Chromium asset blocking post-CAPTCHA (zero Node event-loop overhead)
        if (burstConfig.blockAssetsPostCaptcha) {
          await enableNativeAssetBlocking(managed.cdp, siteConfig.blockedUrlPatterns);
        }

        // 2. Pre-warm Payment Provider DNS + TLS handshakes
        if (burstConfig.preconnectOrigins.length > 0) {
          await injectPreconnectLinks(managed.page, burstConfig.preconnectOrigins);
        }

        // 3. Arm MutationObserver + pre-measured CDP click handle
        managed.armedHandle = await currentAdapter.armContinueTrigger(
          managed.page,
          managed.cdp,
          () => {
            void executeBurstForSession(managed);
          }
        );

        emitState(managed, 'ARMED');
      } catch (err) {
        recordFailure(managed, err, {
          code: 'ARM_ERROR',
          stage: 'ARM',
          source: 'ShardProcess.handleArmShard',
        });
      }
    })
  );
  flushTelemetry();
}

async function runTestLogin(
  msg: Extract<HostToShardMessage, { type: 'SHARD_TEST_LOGIN' }>
): Promise<void> {
  const sessionRunId = `test:${msg.testId}`;
  const emitTestLog = (
    level: LogLevel,
    stage: LogStage,
    code: string | null,
    message: string,
    meta?: { source?: string | null; url?: string | null; selector?: string | null; stack?: string | null }
  ) => {
    sendToHost({
      type: 'SHARD_LOG_BATCH',
      shardId,
      logs: [
        {
          runId: msg.runId,
          sessionRunId,
          loginLabel: msg.label,
          workerId,
          shardId,
          level,
          stage,
          code,
          source: meta?.source ?? null,
          url: meta?.url ?? null,
          selector: meta?.selector ?? null,
          stack: meta?.stack ?? null,
          message,
          timestamp: Date.now(),
        },
      ],
    });
  };

  let page: Page | null = null;
  try {
    const b = await ensureBrowser();
    const context = await b.newContext({
      viewport: headlessMode ? { width: 1440, height: 900 } : null,
    });
    testLoginContexts.add(context);
    context.on('close', () => {
      testLoginContexts.delete(context);
    });

    page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await setWindowPresentation(page, cdp, 'front');

    const adapter: SiteAdapter =
      msg.adapterName === 'live' ? new LiveSiteAdapter() : new MockSiteAdapter();

    const batch: DecryptedBatchPayload = {
      sessionRunId,
      runId: msg.runId,
      loginId: sessionRunId,
      label: msg.label,
      username: msg.username,
      password: msg.password,
      upiId: '',
      priority: 1,
      rankIndex: 0,
      proxyUrl: null,
      customers: [],
    };

    const testFocus: FocusHelper = {
      async withFocus<T>(stage: 'CAPTCHA_1' | 'CAPTCHA_2', fn: () => Promise<T>): Promise<T> {
        if (page && !page.isClosed()) {
          await setWindowPresentation(page, cdp, 'front');
        }
        emitTestLog(
          'info',
          'LOGIN',
          'TEST_LOGIN_CAPTCHA_READY',
          `Credentials filled for ${msg.username} — type CAPTCHA in the Chromium window and click Login.`,
          {
            source: 'ShardProcess.runTestLogin',
            url: page && !page.isClosed() ? page.url() : msg.targetUrl,
            selector: stage === 'CAPTCHA_1' ? '#txtInput' : null,
          }
        );
        // Keep window visible in front — never park or auto-close during Test Login
        return await fn();
      },
    };

    emitTestLog('info', 'LOGIN', 'LOGIN_START', `Opening ${msg.targetUrl} for ${msg.username}...`, {
      source: 'ShardProcess.runTestLogin',
      url: msg.targetUrl,
    });

    await adapter.login(page, msg.targetUrl, batch, msg.siteConfig, testFocus);

    emitTestLog(
      'info',
      'LOGIN',
      'LOGIN_OK',
      `Login succeeded for ${msg.username} — reached ${page.url()}.`,
      {
        source: 'ShardProcess.runTestLogin',
        url: page.url(),
      }
    );

    if (msg.adapterName === 'live') {
      const donationAmount = Math.min(4, Math.max(1, msg.customerCount || 1)) * 10_000;
      emitTestLog(
        'info',
        'NAVIGATE',
        'NAVIGATE_START',
        `Running post-login navigation (Srivani Trust Donations → Continue to Donate → ₹${donationAmount.toLocaleString('en-IN')} for ${msg.customerCount} customer(s) + checkboxes → Continue → Current Booking → Yes → #/edonationConfirmCurrentSrivani)...`,
        {
          source: 'ShardProcess.runTestLogin',
          url: page.url(),
        }
      );
      await adapter.navigateIntermediateSteps(page, batch, msg.siteConfig, msg.customerCount);
    }

    emitTestLog(
      'info',
      'LOGIN',
      'TEST_LOGIN_OK',
      `Test flow succeeded for ${msg.username} — now on ${page.url()} (browser window left open).`,
      {
        source: 'ShardProcess.runTestLogin',
        url: page.url(),
      }
    );
  } catch (err) {
    if (page && page.isClosed()) {
      emitTestLog(
        'warn',
        'LOGIN',
        'TEST_LOGIN_WINDOW_CLOSED',
        `Test Login browser window for "${msg.label}" was closed before reaching #/welcome.`,
        {
          source: 'ShardProcess.runTestLogin',
          url: msg.targetUrl,
        }
      );
      return;
    }

    const currentUrl = page && !page.isClosed() ? page.url() : msg.targetUrl;
    const meta = extractErrorMeta(err, {
      code: 'TEST_LOGIN_ERROR',
      stage: 'LOGIN',
      source: 'ShardProcess.runTestLogin',
      url: currentUrl,
    });
    emitTestLog('error', meta.stage, meta.code, meta.message, {
      source: meta.source,
      url: meta.url,
      selector: meta.selector,
      stack: meta.stack,
    });
  }
}

async function handleMessage(msg: HostToShardMessage): Promise<void> {
  switch (msg.type) {
    case 'SHARD_ASSIGN': {
      burstActive = false;
      for (const s of sessions.values()) {
        s.aborted = true;
        await closeSessionContext(s);
      }
      sessions.clear();
      currentRunId = msg.runId;
      currentTargetUrl = msg.targetUrl;
      currentBurstConfig = msg.burstConfig;
      currentSiteConfig = msg.siteConfig;
      currentAdapter = msg.adapterName === 'live' ? new LiveSiteAdapter() : new MockSiteAdapter();
      burstController = new BurstController(msg.burstConfig);

      for (const batch of msg.batches) {
        sessions.set(batch.sessionRunId, {
          batch,
          context: null,
          page: null,
          cdp: null,
          state: 'QUEUED',
          attemptCount: 0,
          upiSubmittedFlag: false,
          armedHandle: null,
          aborted: false,
          tUnlockMs: null,
          tContinueMs: null,
          tPaymentPageMs: null,
          tProviderMs: null,
          tUpiSentMs: null,
        });
      }
      break;
    }
    case 'SHARD_START_STAGING': {
      if (msg.runId !== currentRunId || !currentBurstConfig) return;
      // Per-shard staging concurrency (spread across shards while keeping background loads smooth)
      const perShardConc = Math.max(
        1,
        Math.ceil(currentBurstConfig.stagingConcurrency / Math.max(1, currentBurstConfig.shardsPerWorker))
      );
      const sem = new AsyncSemaphore(perShardConc);
      const list = [...sessions.values()];
      void Promise.allSettled(
        list.map(async (managed) => {
          const release = await sem.acquire();
          try {
            await stageSingleSession(managed);
          } finally {
            release();
          }
        })
      );
      break;
    }
    case 'SHARD_ARM': {
      if (msg.runId !== currentRunId) return;
      await handleArmShard(msg.burstConfig, msg.siteConfig);
      break;
    }
    case 'SHARD_ABORT': {
      if (msg.runId !== currentRunId) return;
      burstActive = false;
      for (const s of sessions.values()) {
        s.aborted = true;
        if (s.state !== 'DONE' && s.state !== 'UPI_SENT') {
          emitState(s, 'ABORTED');
        }
        if (!s.upiSubmittedFlag || currentBurstConfig?.closeTabOnUpiSent) {
          await closeSessionContext(s);
        }
      }
      flushTelemetry();
      break;
    }
    case 'FOCUS_GRANTED': {
      const waiter = focusWaiters.get(msg.sessionRunId);
      if (waiter) {
        focusWaiters.delete(msg.sessionRunId);
        waiter();
      }
      break;
    }
    case 'SHARD_FOCUS_MANUAL': {
      const managed = sessions.get(msg.sessionRunId);
      if (managed?.page && managed.cdp) {
        await setWindowPresentation(managed.page, managed.cdp, 'front');
      }
      break;
    }
    case 'SHARD_RETRY_SESSION': {
      const managed = sessions.get(msg.sessionRunId);
      if (!managed || managed.upiSubmittedFlag) return;
      if (msg.updatedBatch) {
        managed.batch = msg.updatedBatch;
      }
      void stageSingleSession(managed);
      break;
    }
    case 'SHARD_TEST_LOGIN': {
      void runTestLogin(msg);
      break;
    }
    case 'SHARD_SHUTDOWN': {
      flushTelemetry();
      for (const s of sessions.values()) {
        s.aborted = true;
        await closeSessionContext(s);
      }
      for (const ctx of testLoginContexts) {
        await ctx.close().catch(() => {});
      }
      testLoginContexts.clear();
      if (browser) {
        await browser.close().catch(() => {});
        browser = null;
      }
      process.exit(0);
    }
  }
}

process.on('message', (msg: HostToShardMessage) => {
  void handleMessage(msg).catch((err) => {
    sendToHost({
      type: 'SHARD_ERROR',
      shardId,
      message: err instanceof Error ? err.message : String(err),
    });
  });
});

sendToHost({ type: 'SHARD_READY', shardId, pid: process.pid });
