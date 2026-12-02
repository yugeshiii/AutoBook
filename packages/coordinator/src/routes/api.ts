import os from 'node:os';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AutoBookError,
  BurstConfigSchema,
  GenderSchema,
  LogLevelSchema,
  runPreFlightValidation,
  SiteConfigSchema,
} from '@autobook/shared';
import type { AutoBookRepository } from '../db/repository.js';
import {
  exportReportToCsv,
  generateCustomerTemplateCsv,
  generateLoginTemplateCsv,
  importCustomersFile,
  importLoginsFile,
} from '../import/importer.js';
import type { RunOrchestrator } from '../orchestrator/orchestrator.js';
import type { CoordinatorWsHub } from '../ws/hub.js';

const CreateRunBody = z.object({
  name: z.string().min(1),
  adapterName: z.enum(['mock', 'live']).optional(),
  targetUrl: z.string().optional().default(''),
  scheduledAt: z.string().nullable().optional(),
  burstConfig: BurstConfigSchema.partial().optional(),
  siteConfig: SiteConfigSchema.partial().optional(),
});

const CreateLoginBody = z.object({
  label: z.string().min(1),
  username: z.string().min(1),
  password: z.string().min(1),
  upiId: z.string().min(3),
  priority: z.number().int().min(1).max(9999).optional(),
  isBackup: z.boolean().optional(),
  proxyUrl: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
});

const UpdateLoginBody = CreateLoginBody.partial();

const CreateCustomerBody = z.object({
  loginId: z.string().nullable().optional(),
  slotOrder: z.number().int().min(1).max(4).nullable().optional(),
  fullName: z.string().min(2),
  age: z.number().int().min(1).max(120),
  gender: GenderSchema,
  idType: z.string().min(1).default('AADHAAR'),
  idNumber: z.string().min(2),
  phone: z.string().nullable().optional(),
  extraFields: z.record(z.string()).optional(),
});

const UpdateCustomerBody = CreateCustomerBody.partial();

const TestLoginBody = z.object({
  runId: z.string().optional(),
  loginId: z.string().optional(),
  label: z.string().optional(),
  username: z.string().optional(),
  password: z.string().optional(),
  customerCount: z.number().int().min(1).max(4).optional(),
  adapterName: z.enum(['mock', 'live']).optional(),
  targetUrl: z.string().optional(),
  siteConfig: SiteConfigSchema.partial().optional(),
});

function handleRouteError(reply: { code: (n: number) => { send: (body: unknown) => unknown } }, err: unknown) {
  if (err instanceof AutoBookError) {
    const status =
      err.code.includes('NOT_FOUND')
        ? 404
        : err.code === 'NO_ONLINE_WORKER' || err.code === 'WORKER_SEND_FAILED'
          ? 503
          : 400;
    return reply.code(status).send({
      error: err.code,
      code: err.code,
      stage: err.stage,
      source: err.source,
      url: err.url,
      selector: err.selector,
      message: err.message,
    });
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes('MAX_4_CUSTOMERS_PER_LOGIN')) {
    return reply.code(409).send({ error: 'MAX_4_CUSTOMERS_PER_LOGIN', message: 'A login can have at most 4 customers.' });
  }
  if (msg.includes('UNIQUE constraint failed')) {
    return reply.code(409).send({ error: 'DUPLICATE_ENTRY', message: msg });
  }
  if (msg.includes('NOT_FOUND')) {
    return reply.code(404).send({ error: msg, message: msg });
  }
  return reply.code(400).send({ error: 'BAD_REQUEST', message: msg });
}

export function registerApiRoutes(
  app: FastifyInstance,
  repo: AutoBookRepository,
  orchestrator: RunOrchestrator,
  hub: CoordinatorWsHub
): void {
  // Health & local hardware pre-flight snapshot
  app.get('/api/health', async () => ({
    ok: true,
    timestamp: new Date().toISOString(),
    onlineWorkers: hub.getOnlineWorkerIds().length,
  }));

  app.get('/api/system-check', async () => ({
    hostname: os.hostname(),
    platform: os.platform(),
    cpuModel: os.cpus()[0]?.model ?? 'Unknown',
    cpuThreads: os.cpus().length,
    totalRamMb: Math.round(os.totalmem() / (1024 * 1024)),
    freeRamMb: Math.round(os.freemem() / (1024 * 1024)),
    liveLoginUrl: (process.env.LIVE_LOGIN_URL ?? '').trim(),
    workers: repo.listWorkers(),
  }));

  app.get('/api/workers', async () => ({ workers: repo.listWorkers() }));

  // Templates
  app.get('/api/templates/:type', async (req, reply) => {
    const { type } = req.params as { type: string };
    if (type === 'logins') {
      return reply
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', 'attachment; filename="autobook-logins-template.csv"')
        .send(generateLoginTemplateCsv());
    }
    if (type === 'customers') {
      return reply
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', 'attachment; filename="autobook-customers-template.csv"')
        .send(generateCustomerTemplateCsv());
    }
    return reply.code(404).send({ error: 'UNKNOWN_TEMPLATE' });
  });

  // Runs
  app.get('/api/runs', async () => ({ runs: repo.listRuns() }));

  app.post('/api/runs', async (req, reply) => {
    try {
      const body = CreateRunBody.parse(req.body);
      const adapterName = body.adapterName ?? 'mock';
      const resolvedUrl =
        body.targetUrl.trim() ||
        (adapterName === 'live' ? (process.env.LIVE_LOGIN_URL ?? '').trim() : 'http://127.0.0.1:4100');
      const run = repo.createRun({ ...body, adapterName, targetUrl: resolvedUrl });
      return reply.code(201).send({ run });
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  app.get('/api/runs/:runId', async (req, reply) => {
    const { runId } = req.params as { runId: string };
    const run = repo.getRun(runId);
    if (!run) return reply.code(404).send({ error: 'RUN_NOT_FOUND' });
    return {
      run,
      logins: repo.listLogins(runId),
      customers: repo.listCustomers(runId),
      sessions: repo.listSessionRuns(runId),
    };
  });

  app.patch('/api/runs/:runId', async (req, reply) => {
    try {
      const { runId } = req.params as { runId: string };
      const body = CreateRunBody.partial().parse(req.body);
      const run = repo.updateRun(runId, body);
      if (!run) return reply.code(404).send({ error: 'RUN_NOT_FOUND' });
      return { run };
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  app.delete('/api/runs/:runId', async (req, reply) => {
    const { runId } = req.params as { runId: string };
    const deleted = repo.deleteRun(runId);
    if (!deleted) return reply.code(404).send({ error: 'RUN_NOT_FOUND' });
    return { deleted: true };
  });

  app.post('/api/runs/:runId/validate', async (req, reply) => {
    const { runId } = req.params as { runId: string };
    const run = repo.getRun(runId);
    if (!run) return reply.code(404).send({ error: 'RUN_NOT_FOUND' });
    const validation = runPreFlightValidation(repo.listLogins(runId), repo.listCustomers(runId));
    return { validation };
  });

  app.post('/api/runs/:runId/purge-pii', async (req, reply) => {
    const { runId } = req.params as { runId: string };
    const run = repo.getRun(runId);
    if (!run) return reply.code(404).send({ error: 'RUN_NOT_FOUND' });
    const result = repo.purgeRunPii(runId);
    return { ok: true, ...result };
  });

  // Logins
  app.get('/api/runs/:runId/logins', async (req) => {
    const { runId } = req.params as { runId: string };
    return { logins: repo.listLogins(runId) };
  });

  app.post('/api/runs/:runId/logins', async (req, reply) => {
    try {
      const { runId } = req.params as { runId: string };
      const body = CreateLoginBody.parse(req.body);
      const login = repo.createLogin(runId, body);
      return reply.code(201).send({ login });
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  app.patch('/api/runs/:runId/logins/:loginId', async (req, reply) => {
    try {
      const { loginId } = req.params as { loginId: string };
      const body = UpdateLoginBody.parse(req.body);
      const login = repo.updateLogin(loginId, body);
      if (!login) return reply.code(404).send({ error: 'LOGIN_NOT_FOUND' });
      return { login };
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  app.delete('/api/runs/:runId/logins/:loginId', async (req, reply) => {
    const { loginId } = req.params as { loginId: string };
    const deleted = repo.deleteLogin(loginId);
    if (!deleted) return reply.code(404).send({ error: 'LOGIN_NOT_FOUND' });
    return { deleted: true };
  });

  app.get('/api/runs/:runId/logins/:loginId/password', async (req, reply) => {
    try {
      const { loginId } = req.params as { loginId: string };
      const creds = repo.getDecryptedLoginCredentials(loginId);
      return { password: creds.password };
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  // Customers
  app.get('/api/runs/:runId/customers', async (req) => {
    const { runId } = req.params as { runId: string };
    return { customers: repo.listCustomers(runId) };
  });

  app.post('/api/runs/:runId/customers', async (req, reply) => {
    try {
      const { runId } = req.params as { runId: string };
      const body = CreateCustomerBody.parse(req.body);
      const customer = repo.createCustomer(runId, body);
      return reply.code(201).send({ customer });
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  app.patch('/api/runs/:runId/customers/:customerId', async (req, reply) => {
    try {
      const { customerId } = req.params as { customerId: string };
      const body = UpdateCustomerBody.parse(req.body);
      const customer = repo.updateCustomer(customerId, body);
      if (!customer) return reply.code(404).send({ error: 'CUSTOMER_NOT_FOUND' });
      return { customer };
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  app.delete('/api/runs/:runId/customers/:customerId', async (req, reply) => {
    const { customerId } = req.params as { customerId: string };
    const deleted = repo.deleteCustomer(customerId);
    if (!deleted) return reply.code(404).send({ error: 'CUSTOMER_NOT_FOUND' });
    return { deleted: true };
  });

  // Assignments (hard <=4 per login)
  app.post('/api/runs/:runId/assignments', async (req, reply) => {
    try {
      const body = z
        .object({
          customerId: z.string(),
          loginId: z.string().nullable(),
          slotOrder: z.number().int().min(1).max(4).nullable().optional(),
        })
        .parse(req.body);
      const customer = repo.assignCustomer(body.customerId, body.loginId, body.slotOrder);
      if (!customer) return reply.code(404).send({ error: 'CUSTOMER_NOT_FOUND' });
      return { customer };
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  app.post('/api/runs/:runId/assignments/auto-fill', async (req) => {
    const { runId } = req.params as { runId: string };
    return repo.autoFillUnassigned(runId);
  });

  // Excel / CSV Imports
  app.post('/api/runs/:runId/import/logins', async (req, reply) => {
    try {
      const { runId } = req.params as { runId: string };
      const file = await req.file();
      if (!file) return reply.code(400).send({ error: 'NO_FILE_UPLOADED' });
      const buffer = await file.toBuffer();
      const summary = await importLoginsFile(repo, runId, buffer, file.filename);
      return { summary };
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  app.post('/api/runs/:runId/import/customers', async (req, reply) => {
    try {
      const { runId } = req.params as { runId: string };
      const file = await req.file();
      if (!file) return reply.code(400).send({ error: 'NO_FILE_UPLOADED' });
      const buffer = await file.toBuffer();
      const summary = await importCustomersFile(repo, runId, buffer, file.filename);
      return { summary };
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  // Live Operations
  app.post('/api/test-login', async (req, reply) => {
    try {
      const body = TestLoginBody.parse(req.body ?? {});
      return orchestrator.testLogin(body);
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  app.post('/api/runs/:runId/start-staging', async (req, reply) => {
    try {
      const { runId } = req.params as { runId: string };
      return orchestrator.startStaging(runId);
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  app.post('/api/runs/:runId/arm', async (req, reply) => {
    try {
      const { runId } = req.params as { runId: string };
      return orchestrator.armRun(runId);
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  app.post('/api/runs/:runId/abort', async (req, reply) => {
    try {
      const { runId } = req.params as { runId: string };
      orchestrator.abortRun(runId);
      return { ok: true };
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  app.post('/api/runs/:runId/sessions/:sessionId/focus', async (req, reply) => {
    try {
      const { runId, sessionId } = req.params as { runId: string; sessionId: string };
      const ok = orchestrator.focusSession(runId, sessionId);
      return { ok };
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  app.post('/api/runs/:runId/sessions/:sessionId/retry', async (req, reply) => {
    try {
      const { runId, sessionId } = req.params as { runId: string; sessionId: string };
      const ok = orchestrator.retrySession(runId, sessionId);
      return { ok };
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  app.post('/api/runs/:runId/sessions/:sessionId/swap-backup', async (req, reply) => {
    try {
      const { runId, sessionId } = req.params as { runId: string; sessionId: string };
      const body = z.object({ backupLoginId: z.string().optional() }).parse(req.body ?? {});
      const updated = orchestrator.swapBackupLogin(runId, sessionId, body.backupLoginId);
      return {
        ok: true,
        sessionRunId: updated.sessionRunId,
        loginId: updated.loginId,
        label: updated.label,
        username: updated.username,
      };
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  // Reports & Logs
  app.get('/api/runs/:runId/logs', async (req, reply) => {
    const { runId } = req.params as { runId: string };
    const run = repo.getRun(runId);
    if (!run) return reply.code(404).send({ error: 'RUN_NOT_FOUND' });
    const { level, limit } = req.query as { level?: string; limit?: string };
    const parsedLevel = level && level !== 'all' ? LogLevelSchema.parse(level) : undefined;
    const logs = repo.listRunLogs(runId, {
      level: parsedLevel,
      limit: limit ? Number(limit) : 300,
    });
    return { logs };
  });

  app.delete('/api/runs/:runId/logs', async (req, reply) => {
    const { runId } = req.params as { runId: string };
    const run = repo.getRun(runId);
    if (!run) return reply.code(404).send({ error: 'RUN_NOT_FOUND' });
    const cleared = repo.clearRunLogs(runId);
    return { ok: true, cleared };
  });

  app.get('/api/runs/:runId/report', async (req, reply) => {
    const { runId } = req.params as { runId: string };
    const { format } = req.query as { format?: string };
    const report = repo.getRunReport(runId);
    if (!report) return reply.code(404).send({ error: 'RUN_NOT_FOUND' });

    if (format === 'csv') {
      return reply
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="autobook-report-${runId.slice(0, 8)}.csv"`)
        .send(exportReportToCsv(report));
    }
    return { report };
  });
}
