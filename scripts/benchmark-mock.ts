import crypto from 'node:crypto';
import os from 'node:os';
import { generateValidAadhaarFrom11Digits } from '@autobook/shared';
import { createCoordinatorApp } from '../packages/coordinator/src/server.js';
import { createMockSiteApp } from '../packages/mock-site/src/server.js';
import { WorkerHost } from '../packages/worker/src/host/worker-host.js';

function readArg(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

const sessionsCount = Number(readArg('sessions', '6'));
const shardsCount = Number(readArg('shards', '2'));
const providerMode = readArg('provider-mode', 'redirect') as 'redirect' | 'iframe' | 'popup';
const requiresVerifyVpa = readArg('verify-vpa', 'false') === 'true';
const burstMode = readArg('burst-mode', 'all_at_once') as 'all_at_once' | 'priority_waves';
const waveSize = Number(readArg('wave-size', String(sessionsCount)));
const waveDelayMs = Number(readArg('wave-delay-ms', '0'));
const headful = process.argv.includes('--headful');

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function main(): Promise<void> {
  const initialFreeRamMb = Math.round(os.freemem() / (1024 * 1024));
  const totalRamMb = Math.round(os.totalmem() / (1024 * 1024));

  const mock = await createMockSiteApp({
    providerMode,
    requiresVerifyVpa,
    quotaLimit: sessionsCount + 10,
    fastBenchmarkMode: true,
    paymentDelayMs: 60,
    unlockAtMs: Date.now() + 300_000,
  });
  await mock.app.listen({ host: '127.0.0.1', port: 0 });
  const mockAddress = mock.app.server.address();
  const mockPort = typeof mockAddress === 'object' && mockAddress ? mockAddress.port : 4100;
  const mockUrl = `http://127.0.0.1:${mockPort}`;

  const coord = await createCoordinatorApp({
    dbPath: ':memory:',
    encryptionKeyHex: crypto.randomBytes(32).toString('hex'),
  });
  await coord.app.listen({ host: '127.0.0.1', port: 0 });
  const coordAddress = coord.app.server.address();
  const coordPort = typeof coordAddress === 'object' && coordAddress ? coordAddress.port : 4000;

  const contextsPerShard = Math.max(1, Math.ceil(sessionsCount / shardsCount));
  const worker = new WorkerHost({
    workerId: 'bench-worker-1',
    coordinatorWsUrl: `ws://127.0.0.1:${coordPort}/ws/worker`,
    shardsCount,
    contextsPerShard,
    headless: !headful,
  });

  try {
    console.log(
      `[Benchmark] Starting ${sessionsCount} sessions across ${shardsCount} shard(s) (provider=${providerMode}, verifyVpa=${requiresVerifyVpa}, mode=${burstMode}, headless=${!headful})`
    );
    await worker.start();

    // Wait for worker registration
    for (let i = 0; i < 40; i += 1) {
      if (coord.hub.getOnlineWorkerIds().length > 0) break;
      await sleep(100);
    }
    if (coord.hub.getOnlineWorkerIds().length === 0) {
      throw new Error('Worker failed to register with Coordinator');
    }

    const run = coord.repo.createRun({
      name: `Benchmark-${sessionsCount}x-${providerMode}`,
      adapterName: 'mock',
      targetUrl: mockUrl,
      burstConfig: {
        mode: burstMode,
        waveSize,
        waveDelayMs,
        maxConcurrentPaymentRenders: sessionsCount,
        closeTabOnUpiSent: false,
        windowParkMode: 'minimized',
        stagingConcurrency: Math.min(8, sessionsCount),
        shardsPerWorker: shardsCount,
        contextsPerShard,
        blockAssetsPostCaptcha: true,
        preconnectOrigins: [mockUrl],
      },
      siteConfig: {
        paymentProviderMode: 'auto',
        requiresVerifyVpa,
        mockFastBenchmark: true,
      },
    });

    for (let i = 1; i <= sessionsCount; i += 1) {
      const pad = String(i).padStart(2, '0');
      const login = coord.repo.createLogin(run.id, {
        label: `Batch-${pad}`,
        username: `bench_user_${pad}`,
        password: `BenchPass@${pad}`,
        upiId: `bench${pad}@okhdfcbank`,
        priority: i,
      });
      for (let c = 1; c <= 4; c += 1) {
        coord.repo.createCustomer(run.id, {
          loginId: login.id,
          slotOrder: c,
          fullName: `Bench Customer ${pad}-${c}`,
          age: 20 + ((i + c) % 40),
          gender: c === 4 ? 'T' : c % 2 === 0 ? 'F' : 'M',
          idType: 'AADHAAR',
          idNumber: generateValidAadhaarFrom11Digits(`8888${pad}0000${c}`),
          phone: `98765432${pad.slice(-2)}`,
        });
      }
    }

    const stageStart = Date.now();
    coord.orchestrator.startStaging(run.id);

    // Wait until all sessions reach READY
    const stageTimeoutMs = Math.max(60_000, sessionsCount * 3_000);
    let minFreeRamMb = initialFreeRamMb;
    while (Date.now() - stageStart < stageTimeoutMs) {
      minFreeRamMb = Math.min(minFreeRamMb, Math.round(os.freemem() / (1024 * 1024)));
      const sessions = coord.repo.listSessionRuns(run.id);
      const ready = sessions.filter((s) => s.state === 'READY').length;
      const failed = sessions.filter((s) => s.state === 'FAILED').length;
      if (ready + failed >= sessionsCount) break;
      await sleep(250);
    }

    const staged = coord.repo.listSessionRuns(run.id);
    const readyCount = staged.filter((s) => s.state === 'READY').length;
    console.log(
      `[Benchmark] Staging finished in ${((Date.now() - stageStart) / 1000).toFixed(2)}s — READY: ${readyCount}/${sessionsCount}`
    );
    if (readyCount !== sessionsCount) {
      const fails = staged.filter((s) => s.state !== 'READY').map((s) => `${s.loginLabel}:${s.state}:${s.errorMessage}`);
      throw new Error(`Not all sessions reached READY: ${fails.join('; ')}`);
    }

    // ARM all READY sessions
    coord.orchestrator.armRun(run.id);
    for (let i = 0; i < 60; i += 1) {
      const armed = coord.repo.listSessionRuns(run.id).filter((s) => s.state === 'ARMED').length;
      if (armed === sessionsCount) break;
      await sleep(100);
    }

    // Trigger T = 0 in 2.5 seconds across all sessions simultaneously
    mock.setUnlockInSeconds(3);
    console.log('[Benchmark] ARMED! Mock T=0 countdown triggered (3s)...');

    const burstWaitStart = Date.now();
    while (Date.now() - burstWaitStart < 45_000) {
      minFreeRamMb = Math.min(minFreeRamMb, Math.round(os.freemem() / (1024 * 1024)));
      const cur = coord.repo.listSessionRuns(run.id);
      const finished = cur.filter((s) => s.state === 'DONE' || s.state === 'FAILED').length;
      if (finished >= sessionsCount) break;
      await sleep(200);
    }

    const report = coord.repo.getRunReport(run.id)!;
    const mockStats = mock.getStats();
    const peakRamDeltaMb = Math.max(0, initialFreeRamMb - minFreeRamMb);

    console.log('\n================ BENCHMARK REPORT ================');
    console.log(`Sessions:          ${sessionsCount} (${shardsCount} shards × ${contextsPerShard} contexts)`);
    console.log(`Provider Mode:     ${providerMode} (verifyVpa=${requiresVerifyVpa})`);
    console.log(`State Counts:      ${JSON.stringify(report.countsByState)}`);
    console.log(`Mock UPI Received: ${mockStats.upiSentCount} / ${sessionsCount}`);
    console.log(
      `T=0 -> Continue:   min=${report.continueLatency.minMs}ms | p50=${report.continueLatency.p50Ms}ms | p95=${report.continueLatency.p95Ms}ms | max=${report.continueLatency.maxMs}ms`
    );
    console.log(
      `T=0 -> UPI Sent:   min=${report.totalBurstLatency.minMs}ms | p50=${report.totalBurstLatency.p50Ms}ms | p95=${report.totalBurstLatency.p95Ms}ms | max=${report.totalBurstLatency.maxMs}ms`
    );
    console.log(
      `System RAM:        total=${(totalRamMb / 1024).toFixed(1)}GB | minFree=${(minFreeRamMb / 1024).toFixed(1)}GB | peakDelta≈${peakRamDeltaMb}MB`
    );
    console.log('==================================================\n');

    if (mockStats.upiSentCount !== sessionsCount || (report.countsByState.DONE ?? 0) !== sessionsCount) {
      const failures = report.sessions
        .filter((s) => s.state !== 'DONE')
        .map((s) => `${s.loginLabel}: ${s.state} (${s.errorCode ?? ''} ${s.errorMessage ?? ''})`);
      throw new Error(`Benchmark had incomplete sessions: ${failures.join('; ')}`);
    }
  } finally {
    await worker.stop();
    await coord.close();
    await mock.app.close();
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[Benchmark] FAILED:', err);
    process.exit(1);
  });
