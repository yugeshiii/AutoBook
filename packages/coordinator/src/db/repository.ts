import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AutoBookError,
  BurstConfigSchema,
  computePercentiles,
  DEFAULT_BURST_CONFIG,
  DEFAULT_SITE_CONFIG,
  GenderSchema,
  maskAadhaar,
  maskSecret,
  MAX_CUSTOMERS_PER_LOGIN,
  normalizeIdNumber,
  sanitizeAadhaar,
  SiteConfigSchema,
  validateAadhaar,
  type BurstConfig,
  type CustomerDto,
  type DecryptedBatchPayload,
  type DecryptedCustomerPayload,
  type Gender,
  type LogLevel,
  type LogStage,
  type LoginDto,
  type RunDto,
  type RunLogEntryDto,
  type RunReportDto,
  type RunStatus,
  type SessionLogPayload,
  type SessionRunDto,
  type SessionTelemetryUpdate,
  type SiteConfig,
  type WorkerInfoDto,
} from '@autobook/shared';
import { SecretVault } from '../crypto/secrets.js';
import { toPlainRow, toPlainRows, withTransaction } from './database.js';

export interface CreateRunInput {
  name: string;
  adapterName?: 'mock' | 'live';
  targetUrl: string;
  scheduledAt?: string | null;
  burstConfig?: Partial<BurstConfig>;
  siteConfig?: Partial<SiteConfig>;
}

export interface CreateLoginInput {
  label: string;
  username: string;
  password: string;
  upiId: string;
  priority?: number;
  isBackup?: boolean;
  proxyUrl?: string | null;
  notes?: string | null;
}

export interface UpdateLoginInput {
  label?: string;
  username?: string;
  password?: string;
  upiId?: string;
  priority?: number;
  isBackup?: boolean;
  proxyUrl?: string | null;
  notes?: string | null;
}

export interface CreateCustomerInput {
  loginId?: string | null;
  slotOrder?: number | null;
  fullName: string;
  age: number;
  gender: string;
  idType: string;
  idNumber: string;
  phone?: string | null;
  extraFields?: Record<string, string>;
}

export interface UpdateCustomerInput {
  loginId?: string | null;
  slotOrder?: number | null;
  fullName?: string;
  age?: number;
  gender?: string;
  idType?: string;
  idNumber?: string;
  phone?: string | null;
  extraFields?: Record<string, string>;
}

export class AutoBookRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly vault: SecretVault
  ) {}

  private mapRun(row: Record<string, unknown>): RunDto {
    return {
      id: String(row.id),
      name: String(row.name),
      adapterName: (row.adapter_name === 'live' ? 'live' : 'mock') as 'mock' | 'live',
      targetUrl: String(row.target_url),
      scheduledAt: row.scheduled_at ? String(row.scheduled_at) : null,
      status: String(row.status) as RunStatus,
      burstConfig: BurstConfigSchema.parse(JSON.parse(String(row.burst_config_json))),
      siteConfig: SiteConfigSchema.parse(JSON.parse(String(row.site_config_json))),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapLogin(row: Record<string, unknown>): LoginDto {
    return {
      id: String(row.id),
      runId: String(row.run_id),
      label: String(row.label),
      username: String(row.username),
      hasPassword: Boolean(row.password_enc),
      upiId: String(row.upi_id),
      priority: Number(row.priority),
      isBackup: Number(row.is_backup) === 1,
      assignedWorkerId: row.assigned_worker_id ? String(row.assigned_worker_id) : null,
      proxyUrl: row.proxy_url ? String(row.proxy_url) : null,
      notes: row.notes ? String(row.notes) : null,
      customerCount: Number(row.customer_count ?? 0),
      createdAt: String(row.created_at),
    };
  }

  private mapCustomer(row: Record<string, unknown>): CustomerDto {
    const rawGender = String(row.gender).trim().toUpperCase();
    const gender: Gender = GenderSchema.safeParse(rawGender).success ? (rawGender as Gender) : 'M';
    return {
      id: String(row.id),
      runId: String(row.run_id),
      loginId: row.login_id ? String(row.login_id) : null,
      slotOrder: row.slot_order !== null && row.slot_order !== undefined ? Number(row.slot_order) : null,
      fullName: String(row.full_name),
      age: Number(row.age),
      gender,
      idType: String(row.id_type),
      idNumberMasked: String(row.id_number_masked ?? ''),
      hasIdNumber: Boolean(row.id_number_enc),
      idNumberHash: String(row.id_number_hash),
      idNumberValid: Boolean(row.id_number_enc),
      phone: row.phone ? String(row.phone) : null,
      extraFields: JSON.parse(String(row.extra_fields_json ?? '{}')),
      createdAt: String(row.created_at),
    };
  }

  private mapSessionRun(row: Record<string, unknown>): SessionRunDto {
    return {
      id: String(row.id),
      runId: String(row.run_id),
      loginId: String(row.login_id),
      loginLabel: String(row.login_label ?? ''),
      username: String(row.username ?? ''),
      upiId: String(row.upi_id ?? ''),
      priority: Number(row.priority ?? 100),
      customerCount: Number(row.customer_count ?? 0),
      workerId: row.worker_id ? String(row.worker_id) : null,
      shardId: row.shard_id !== null && row.shard_id !== undefined ? Number(row.shard_id) : null,
      state: String(row.state) as SessionRunDto['state'],
      attemptCount: Number(row.attempt_count ?? 0),
      stagedAt: row.staged_at ? String(row.staged_at) : null,
      armedAt: row.armed_at ? String(row.armed_at) : null,
      tUnlockMs: row.t_unlock_ms !== null && row.t_unlock_ms !== undefined ? Number(row.t_unlock_ms) : null,
      tContinueMs: row.t_continue_ms !== null && row.t_continue_ms !== undefined ? Number(row.t_continue_ms) : null,
      tPaymentPageMs:
        row.t_payment_page_ms !== null && row.t_payment_page_ms !== undefined
          ? Number(row.t_payment_page_ms)
          : null,
      tProviderMs: row.t_provider_ms !== null && row.t_provider_ms !== undefined ? Number(row.t_provider_ms) : null,
      tUpiSentMs: row.t_upi_sent_ms !== null && row.t_upi_sent_ms !== undefined ? Number(row.t_upi_sent_ms) : null,
      upiSubmittedFlag: Number(row.upi_submitted_flag ?? 0) === 1,
      errorCode: row.error_code ? String(row.error_code) : null,
      errorMessage: row.error_message ? String(row.error_message) : null,
      updatedAt: String(row.updated_at),
    };
  }

  // ---- Runs ----

  listRuns(): RunDto[] {
    const rows = toPlainRows(
      this.db.prepare('SELECT * FROM runs ORDER BY created_at DESC').all()
    );
    return rows.map((r) => this.mapRun(r));
  }

  getRun(runId: string): RunDto | null {
    const row = toPlainRow(this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId));
    return row ? this.mapRun(row) : null;
  }

  createRun(input: CreateRunInput): RunDto {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const burstConfig = BurstConfigSchema.parse({
      ...DEFAULT_BURST_CONFIG,
      ...(input.burstConfig ?? {}),
    });
    const siteConfig = SiteConfigSchema.parse({
      ...DEFAULT_SITE_CONFIG,
      ...(input.siteConfig ?? {}),
    });

    this.db
      .prepare(
        `INSERT INTO runs (id, name, adapter_name, target_url, scheduled_at, status, burst_config_json, site_config_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?, ?)`
      )
      .run(
        id,
        input.name.trim(),
        input.adapterName ?? 'mock',
        input.targetUrl.trim(),
        input.scheduledAt ?? null,
        JSON.stringify(burstConfig),
        JSON.stringify(siteConfig),
        now,
        now
      );

    return this.getRun(id)!;
  }

  updateRun(
    runId: string,
    patch: Partial<Pick<CreateRunInput, 'name' | 'adapterName' | 'targetUrl' | 'scheduledAt' | 'burstConfig' | 'siteConfig'>>
  ): RunDto | null {
    const existing = this.getRun(runId);
    if (!existing) return null;

    const burstConfig = patch.burstConfig
      ? BurstConfigSchema.parse({ ...existing.burstConfig, ...patch.burstConfig })
      : existing.burstConfig;
    const siteConfig = patch.siteConfig
      ? SiteConfigSchema.parse({ ...existing.siteConfig, ...patch.siteConfig })
      : existing.siteConfig;
    const now = new Date().toISOString();

    this.db
      .prepare(
        `UPDATE runs
         SET name = ?, adapter_name = ?, target_url = ?, scheduled_at = ?,
             burst_config_json = ?, site_config_json = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.name !== undefined ? patch.name.trim() : existing.name,
        patch.adapterName ?? existing.adapterName,
        patch.targetUrl !== undefined ? patch.targetUrl.trim() : existing.targetUrl,
        patch.scheduledAt !== undefined ? patch.scheduledAt : existing.scheduledAt,
        JSON.stringify(burstConfig),
        JSON.stringify(siteConfig),
        now,
        runId
      );

    return this.getRun(runId);
  }

  updateRunStatus(runId: string, status: RunStatus): void {
    this.db
      .prepare('UPDATE runs SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, new Date().toISOString(), runId);
  }

  deleteRun(runId: string): boolean {
    const info = this.db.prepare('DELETE FROM runs WHERE id = ?').run(runId);
    return Number(info.changes) > 0;
  }

  // ---- Logins ----

  listLogins(runId: string): LoginDto[] {
    const rows = toPlainRows(
      this.db
        .prepare(
          `SELECT l.*, (SELECT COUNT(*) FROM customers c WHERE c.login_id = l.id) AS customer_count
           FROM logins l
           WHERE l.run_id = ?
           ORDER BY l.is_backup ASC, l.priority ASC, l.label ASC`
        )
        .all(runId)
    );
    return rows.map((r) => this.mapLogin(r));
  }

  getLogin(loginId: string): LoginDto | null {
    const row = toPlainRow(
      this.db
        .prepare(
          `SELECT l.*, (SELECT COUNT(*) FROM customers c WHERE c.login_id = l.id) AS customer_count
           FROM logins l WHERE l.id = ?`
        )
        .get(loginId)
    );
    return row ? this.mapLogin(row) : null;
  }

  getDecryptedLoginCredentials(loginId: string): {
    id: string;
    runId: string;
    label: string;
    username: string;
    password: string;
    upiId: string;
  } {
    const row = toPlainRow(this.db.prepare('SELECT * FROM logins WHERE id = ?').get(loginId));
    if (!row) {
      throw new AutoBookError({
        code: 'LOGIN_NOT_FOUND',
        stage: 'LOGIN',
        source: 'AutoBookRepository.getDecryptedLoginCredentials',
        message: `Login account "${loginId}" was not found in Coordinator SQLite.`,
      });
    }
    if (!row.password_enc || !row.password_iv || !row.password_tag) {
      throw new AutoBookError({
        code: 'LOGIN_PASSWORD_MISSING',
        stage: 'LOGIN',
        source: 'AutoBookRepository.getDecryptedLoginCredentials',
        message: `Login "${String(row.label)}" has no saved password (may have been purged). Re-enter its password first.`,
      });
    }
    const password = this.vault.decrypt({
      enc: String(row.password_enc),
      iv: String(row.password_iv),
      tag: String(row.password_tag),
    });
    return {
      id: String(row.id),
      runId: String(row.run_id),
      label: String(row.label),
      username: String(row.username),
      password,
      upiId: String(row.upi_id),
    };
  }

  createLogin(runId: string, input: CreateLoginInput): LoginDto {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const pwd = this.vault.encrypt(input.password);

    this.db
      .prepare(
        `INSERT INTO logins (id, run_id, label, username, password_enc, password_iv, password_tag, upi_id, priority, is_backup, proxy_url, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        runId,
        input.label.trim(),
        input.username.trim(),
        pwd.enc,
        pwd.iv,
        pwd.tag,
        input.upiId.trim(),
        input.priority ?? 100,
        input.isBackup ? 1 : 0,
        input.proxyUrl ?? null,
        input.notes ?? null,
        now
      );

    return this.getLogin(id)!;
  }

  updateLogin(loginId: string, patch: UpdateLoginInput): LoginDto | null {
    const existingRow = toPlainRow(this.db.prepare('SELECT * FROM logins WHERE id = ?').get(loginId));
    if (!existingRow) return null;

    let enc = existingRow.password_enc as string | null;
    let iv = existingRow.password_iv as string | null;
    let tag = existingRow.password_tag as string | null;
    if (patch.password !== undefined && patch.password !== '') {
      const blob = this.vault.encrypt(patch.password);
      enc = blob.enc;
      iv = blob.iv;
      tag = blob.tag;
    }

    this.db
      .prepare(
        `UPDATE logins
         SET label = ?, username = ?, password_enc = ?, password_iv = ?, password_tag = ?,
             upi_id = ?, priority = ?, is_backup = ?, proxy_url = ?, notes = ?
         WHERE id = ?`
      )
      .run(
        patch.label !== undefined ? patch.label.trim() : String(existingRow.label),
        patch.username !== undefined ? patch.username.trim() : String(existingRow.username),
        enc,
        iv,
        tag,
        patch.upiId !== undefined ? patch.upiId.trim() : String(existingRow.upi_id),
        patch.priority !== undefined ? patch.priority : Number(existingRow.priority),
        patch.isBackup !== undefined ? (patch.isBackup ? 1 : 0) : Number(existingRow.is_backup),
        patch.proxyUrl !== undefined ? patch.proxyUrl : (existingRow.proxy_url as string | null),
        patch.notes !== undefined ? patch.notes : (existingRow.notes as string | null),
        loginId
      );

    return this.getLogin(loginId);
  }

  deleteLogin(loginId: string): boolean {
    const info = this.db.prepare('DELETE FROM logins WHERE id = ?').run(loginId);
    return Number(info.changes) > 0;
  }

  // ---- Customers & Assignments ----

  listCustomers(runId: string): CustomerDto[] {
    const rows = toPlainRows(
      this.db
        .prepare(
          `SELECT * FROM customers
           WHERE run_id = ?
           ORDER BY COALESCE(login_id, 'zzzz'), COALESCE(slot_order, 99), created_at ASC`
        )
        .all(runId)
    );
    return rows.map((r) => this.mapCustomer(r));
  }

  getCustomer(customerId: string): CustomerDto | null {
    const row = toPlainRow(this.db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId));
    return row ? this.mapCustomer(row) : null;
  }

  private getNextFreeSlot(loginId: string): number {
    const usedRows = toPlainRows<{ slot_order: number | null }>(
      this.db.prepare('SELECT slot_order FROM customers WHERE login_id = ?').all(loginId)
    );
    const used = new Set(usedRows.map((r) => r.slot_order).filter((v): v is number => v !== null));
    for (let slot = 1; slot <= MAX_CUSTOMERS_PER_LOGIN; slot += 1) {
      if (!used.has(slot)) return slot;
    }
    throw new Error('MAX_4_CUSTOMERS_PER_LOGIN');
  }

  createCustomer(runId: string, input: CreateCustomerInput): CustomerDto {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const idType = (input.idType || 'AADHAAR').trim().toUpperCase();
    const gender = GenderSchema.parse(input.gender.trim().toUpperCase());
    if (!Number.isInteger(input.age) || input.age < 1 || input.age > 120) {
      throw new Error('INVALID_AGE: Age must be an integer between 1 and 120.');
    }

    let normalizedId = normalizeIdNumber(input.idNumber);
    let masked = maskSecret(normalizedId, 4);
    if (idType === 'AADHAAR') {
      const check = validateAadhaar(input.idNumber);
      if (!check.valid) {
        throw new Error(`INVALID_AADHAAR: ${check.error}`);
      }
      normalizedId = sanitizeAadhaar(input.idNumber);
      masked = maskAadhaar(normalizedId);
    }

    const idBlob = this.vault.encrypt(normalizedId);
    const idHash = this.vault.hashForDedup(runId, normalizedId);

    const loginId = input.loginId ?? null;
    const slotOrder = loginId ? input.slotOrder ?? this.getNextFreeSlot(loginId) : null;

    this.db
      .prepare(
        `INSERT INTO customers (
           id, run_id, login_id, slot_order, full_name, age, gender,
           id_type, id_number_enc, id_number_iv, id_number_tag, id_number_masked, id_number_hash,
           phone, extra_fields_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        runId,
        loginId,
        slotOrder,
        input.fullName.trim(),
        input.age,
        gender,
        idType,
        idBlob.enc,
        idBlob.iv,
        idBlob.tag,
        masked,
        idHash,
        input.phone ? input.phone.trim() : null,
        JSON.stringify(input.extraFields ?? {}),
        now
      );

    return this.getCustomer(id)!;
  }

  updateCustomer(customerId: string, patch: UpdateCustomerInput): CustomerDto | null {
    const existing = toPlainRow(this.db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId));
    if (!existing) return null;

    let idEnc = existing.id_number_enc as string | null;
    let idIv = existing.id_number_iv as string | null;
    let idTag = existing.id_number_tag as string | null;
    let idMasked = String(existing.id_number_masked ?? '');
    let idHash = String(existing.id_number_hash);

    const nextIdType = (patch.idType !== undefined ? patch.idType : String(existing.id_type)).trim().toUpperCase();
    const nextGender =
      patch.gender !== undefined
        ? GenderSchema.parse(patch.gender.trim().toUpperCase())
        : String(existing.gender).trim().toUpperCase();
    const nextAge = patch.age !== undefined ? patch.age : Number(existing.age);
    if (!Number.isInteger(nextAge) || nextAge < 1 || nextAge > 120) {
      throw new Error('INVALID_AGE: Age must be an integer between 1 and 120.');
    }

    if (patch.idNumber !== undefined && patch.idNumber.trim() !== '') {
      let normalized = normalizeIdNumber(patch.idNumber);
      let masked = maskSecret(normalized, 4);
      if (nextIdType === 'AADHAAR') {
        const check = validateAadhaar(patch.idNumber);
        if (!check.valid) {
          throw new Error(`INVALID_AADHAAR: ${check.error}`);
        }
        normalized = sanitizeAadhaar(patch.idNumber);
        masked = maskAadhaar(normalized);
      }
      const blob = this.vault.encrypt(normalized);
      idEnc = blob.enc;
      idIv = blob.iv;
      idTag = blob.tag;
      idMasked = masked;
      idHash = this.vault.hashForDedup(String(existing.run_id), normalized);
    }

    const nextLoginId = patch.loginId !== undefined ? patch.loginId : (existing.login_id as string | null);
    let nextSlot: number | null =
      patch.slotOrder !== undefined
        ? patch.slotOrder
        : existing.slot_order !== null && existing.slot_order !== undefined
          ? Number(existing.slot_order)
          : null;

    if (nextLoginId === null) {
      nextSlot = null;
    } else if (nextLoginId !== existing.login_id && patch.slotOrder === undefined) {
      nextSlot = this.getNextFreeSlot(nextLoginId);
    }

    this.db
      .prepare(
        `UPDATE customers
         SET login_id = ?, slot_order = ?, full_name = ?, age = ?, gender = ?,
             id_type = ?, id_number_enc = ?, id_number_iv = ?, id_number_tag = ?,
             id_number_masked = ?, id_number_hash = ?, phone = ?, extra_fields_json = ?
         WHERE id = ?`
      )
      .run(
        nextLoginId,
        nextSlot,
        patch.fullName !== undefined ? patch.fullName.trim() : String(existing.full_name),
        nextAge,
        nextGender,
        nextIdType,
        idEnc,
        idIv,
        idTag,
        idMasked,
        idHash,
        patch.phone !== undefined ? (patch.phone ? patch.phone.trim() : null) : (existing.phone as string | null),
        patch.extraFields !== undefined
          ? JSON.stringify(patch.extraFields)
          : String(existing.extra_fields_json ?? '{}'),
        customerId
      );

    return this.getCustomer(customerId);
  }

  deleteCustomer(customerId: string): boolean {
    const info = this.db.prepare('DELETE FROM customers WHERE id = ?').run(customerId);
    return Number(info.changes) > 0;
  }

  assignCustomer(customerId: string, loginId: string | null, slotOrder?: number | null): CustomerDto | null {
    return withTransaction(this.db, () => {
      if (loginId !== null) {
        const login = this.getLogin(loginId);
        if (!login) throw new Error('LOGIN_NOT_FOUND');
        if (login.isBackup) throw new Error('CANNOT_ASSIGN_TO_BACKUP_LOGIN');
      }
      return this.updateCustomer(customerId, { loginId, slotOrder });
    });
  }

  autoFillUnassigned(runId: string): { assignedCount: number; remainingUnassigned: number } {
    return withTransaction(this.db, () => {
      const logins = this.listLogins(runId).filter((l) => !l.isBackup);
      const unassigned = this.listCustomers(runId).filter((c) => c.loginId === null);

      let assignedCount = 0;
      let cursor = 0;

      for (const login of logins) {
        const current = toPlainRows<{ slot_order: number | null }>(
          this.db.prepare('SELECT slot_order FROM customers WHERE login_id = ?').all(login.id)
        );
        const usedSlots = new Set(current.map((r) => r.slot_order).filter((v): v is number => v !== null));

        for (let slot = 1; slot <= MAX_CUSTOMERS_PER_LOGIN && cursor < unassigned.length; slot += 1) {
          if (usedSlots.has(slot)) continue;
          const customer = unassigned[cursor++];
          this.db
            .prepare('UPDATE customers SET login_id = ?, slot_order = ? WHERE id = ?')
            .run(login.id, slot, customer.id);
          assignedCount += 1;
        }
      }

      return {
        assignedCount,
        remainingUnassigned: unassigned.length - assignedCount,
      };
    });
  }

  // ---- Batch Decryption & Session Runs ----

  buildDecryptedBatches(runId: string): DecryptedBatchPayload[] {
    const now = new Date().toISOString();
    const activeLogins = toPlainRows(
      this.db
        .prepare(
          `SELECT l.* FROM logins l
           WHERE l.run_id = ? AND l.is_backup = 0
           ORDER BY l.priority ASC, l.label ASC`
        )
        .all(runId)
    );

    const batches: DecryptedBatchPayload[] = [];

    withTransaction(this.db, () => {
      for (const lRow of activeLogins) {
        const loginId = String(lRow.id);
        const cRows = toPlainRows(
          this.db
            .prepare(
              `SELECT * FROM customers WHERE login_id = ? ORDER BY COALESCE(slot_order, 99) ASC, created_at ASC`
            )
            .all(loginId)
        );
        if (cRows.length === 0) continue;

        if (!lRow.password_enc || !lRow.password_iv || !lRow.password_tag) {
          throw new Error(`Login ${lRow.label} is missing encrypted password.`);
        }

        const existingSession = toPlainRow(
          this.db
            .prepare('SELECT id FROM session_runs WHERE run_id = ? AND login_id = ?')
            .get(runId, loginId)
        );
        const sessionRunId = existingSession ? String(existingSession.id) : crypto.randomUUID();

        if (!existingSession) {
          this.db
            .prepare(
              `INSERT INTO session_runs (id, run_id, login_id, state, updated_at)
               VALUES (?, ?, ?, 'QUEUED', ?)`
            )
            .run(sessionRunId, runId, loginId, now);
        }

        const password = this.vault.decrypt({
          enc: String(lRow.password_enc),
          iv: String(lRow.password_iv),
          tag: String(lRow.password_tag),
        });

        const customers: DecryptedCustomerPayload[] = cRows.map((c, idx) => {
          if (!c.id_number_enc || !c.id_number_iv || !c.id_number_tag) {
            throw new Error(`Customer ${c.full_name} is missing encrypted ID number.`);
          }
          return {
            id: String(c.id),
            slotOrder: Number(c.slot_order ?? idx + 1),
            fullName: String(c.full_name),
            age: Number(c.age),
            gender: String(c.gender),
            idType: String(c.id_type),
            idNumber: this.vault.decrypt({
              enc: String(c.id_number_enc),
              iv: String(c.id_number_iv),
              tag: String(c.id_number_tag),
            }),
            phone: c.phone ? String(c.phone) : null,
            extraFields: JSON.parse(String(c.extra_fields_json ?? '{}')),
          };
        });

        batches.push({
          sessionRunId,
          runId,
          loginId,
          label: String(lRow.label),
          username: String(lRow.username),
          password,
          upiId: String(lRow.upi_id),
          priority: Number(lRow.priority),
          rankIndex: batches.length,
          proxyUrl: lRow.proxy_url ? String(lRow.proxy_url) : null,
          customers,
        });
      }
    });

    return batches;
  }

  swapSessionToBackupLogin(
    runId: string,
    sessionRunId: string,
    backupLoginId?: string
  ): DecryptedBatchPayload {
    return withTransaction(this.db, () => {
      const session = toPlainRow(
        this.db
          .prepare('SELECT * FROM session_runs WHERE id = ? AND run_id = ?')
          .get(sessionRunId, runId)
      );
      if (!session) throw new Error('SESSION_NOT_FOUND');

      const oldLoginId = String(session.login_id);
      const oldLogin = toPlainRow(this.db.prepare('SELECT * FROM logins WHERE id = ?').get(oldLoginId));
      if (!oldLogin) throw new Error('LOGIN_NOT_FOUND');

      const backupRow = backupLoginId
        ? toPlainRow(
            this.db
              .prepare('SELECT * FROM logins WHERE id = ? AND run_id = ? AND is_backup = 1')
              .get(backupLoginId, runId)
          )
        : toPlainRow(
            this.db
              .prepare(
                `SELECT * FROM logins WHERE run_id = ? AND is_backup = 1
                 ORDER BY priority ASC, created_at ASC LIMIT 1`
              )
              .get(runId)
          );
      if (!backupRow) throw new Error('NO_BACKUP_LOGIN_AVAILABLE');

      const newLoginId = String(backupRow.id);

      // Promote backup login to active and demote failed login
      this.db
        .prepare('UPDATE logins SET is_backup = 0, priority = ?, upi_id = ? WHERE id = ?')
        .run(
          Number(oldLogin.priority),
          String(backupRow.upi_id || oldLogin.upi_id),
          newLoginId
        );
      this.db
        .prepare('UPDATE logins SET is_backup = 1, notes = ? WHERE id = ?')
        .run(`Replaced by ${backupRow.label} at ${new Date().toISOString()}`, oldLoginId);

      // Reassign the <=4 customers to the newly promoted login
      this.db
        .prepare('UPDATE customers SET login_id = ? WHERE login_id = ?')
        .run(newLoginId, oldLoginId);

      // Point session_run to the new login & reset state
      this.db
        .prepare(
          `UPDATE session_runs
           SET login_id = ?, state = 'QUEUED', error_code = NULL, error_message = NULL, updated_at = ?
           WHERE id = ?`
        )
        .run(newLoginId, new Date().toISOString(), sessionRunId);

      const allBatches = this.buildDecryptedBatches(runId);
      const updated = allBatches.find((b) => b.sessionRunId === sessionRunId);
      if (!updated) throw new Error('SWAP_REBUILD_FAILED');
      return updated;
    });
  }

  assignWorkerToSessions(runId: string, workerId: string, sessionRunIds: string[]): void {
    withTransaction(this.db, () => {
      const stmt = this.db.prepare(
        'UPDATE session_runs SET worker_id = ?, updated_at = ? WHERE run_id = ? AND id = ?'
      );
      const now = new Date().toISOString();
      for (const sid of sessionRunIds) {
        stmt.run(workerId, now, runId, sid);
      }
    });
  }

  listSessionRuns(runId: string): SessionRunDto[] {
    const rows = toPlainRows(
      this.db
        .prepare(
          `SELECT sr.*, l.label AS login_label, l.username, l.upi_id, l.priority,
                  (SELECT COUNT(*) FROM customers c WHERE c.login_id = l.id) AS customer_count
           FROM session_runs sr
           JOIN logins l ON l.id = sr.login_id
           WHERE sr.run_id = ?
           ORDER BY l.priority ASC, l.label ASC`
        )
        .all(runId)
    );
    return rows.map((r) => this.mapSessionRun(r));
  }

  applyTelemetryUpdates(updates: SessionTelemetryUpdate[]): void {
    if (updates.length === 0) return;
    withTransaction(this.db, () => {
      const stmt = this.db.prepare(
        `UPDATE session_runs
         SET worker_id = COALESCE(?, worker_id),
             shard_id = COALESCE(?, shard_id),
             state = ?,
             attempt_count = COALESCE(?, attempt_count),
             staged_at = CASE WHEN ? = 'READY' AND staged_at IS NULL THEN ? ELSE staged_at END,
             armed_at = CASE WHEN ? = 'ARMED' AND armed_at IS NULL THEN ? ELSE armed_at END,
             t_unlock_ms = COALESCE(?, t_unlock_ms),
             t_continue_ms = COALESCE(?, t_continue_ms),
             t_payment_page_ms = COALESCE(?, t_payment_page_ms),
             t_provider_ms = COALESCE(?, t_provider_ms),
             t_upi_sent_ms = COALESCE(?, t_upi_sent_ms),
             upi_submitted_flag = CASE WHEN ? = 1 THEN 1 ELSE upi_submitted_flag END,
             error_code = ?,
             error_message = ?,
             updated_at = ?
         WHERE id = ?`
      );

      for (const u of updates) {
        const nowIso = new Date(u.timestamp).toISOString();
        stmt.run(
          u.workerId,
          u.shardId,
          u.state,
          u.attemptCount ?? null,
          u.state,
          nowIso,
          u.state,
          nowIso,
          u.tUnlockMs ?? null,
          u.tContinueMs ?? null,
          u.tPaymentPageMs ?? null,
          u.tProviderMs ?? null,
          u.tUpiSentMs ?? null,
          u.upiSubmittedFlag ? 1 : 0,
          u.errorCode ?? null,
          u.errorMessage ?? null,
          nowIso,
          u.sessionRunId
        );
      }
    });
  }

  getRunReport(runId: string): RunReportDto | null {
    const run = this.getRun(runId);
    if (!run) return null;
    const sessions = this.listSessionRuns(runId);

    const countsByState: Record<string, number> = {};
    const continueLatencies: number[] = [];
    const totalLatencies: number[] = [];

    for (const s of sessions) {
      countsByState[s.state] = (countsByState[s.state] ?? 0) + 1;
      if (s.tUnlockMs !== null && s.tContinueMs !== null && s.tContinueMs >= s.tUnlockMs) {
        continueLatencies.push(s.tContinueMs - s.tUnlockMs);
      }
      if (s.tUnlockMs !== null && s.tUpiSentMs !== null && s.tUpiSentMs >= s.tUnlockMs) {
        totalLatencies.push(s.tUpiSentMs - s.tUnlockMs);
      }
    }

    return {
      run,
      generatedAt: new Date().toISOString(),
      countsByState,
      continueLatency: computePercentiles(continueLatencies),
      totalBurstLatency: computePercentiles(totalLatencies),
      sessions,
    };
  }

  purgeRunPii(runId: string): { purgedLogins: number; purgedCustomers: number } {
    return withTransaction(this.db, () => {
      const lInfo = this.db
        .prepare(
          `UPDATE logins
           SET password_enc = NULL, password_iv = NULL, password_tag = NULL
           WHERE run_id = ?`
        )
        .run(runId);
      const cInfo = this.db
        .prepare(
          `UPDATE customers
           SET id_number_enc = NULL, id_number_iv = NULL, id_number_tag = NULL,
               phone = NULL, extra_fields_json = '{}'
           WHERE run_id = ?`
        )
        .run(runId);
      return {
        purgedLogins: Number(lInfo.changes),
        purgedCustomers: Number(cInfo.changes),
      };
    });
  }

  // ---- Workers ----

  upsertWorker(worker: Omit<WorkerInfoDto, 'lastHeartbeatAt'>): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO workers (id, hostname, ip_address, shards_count, contexts_per_shard, status, ram_free_mb, cpu_load_pct, last_heartbeat_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           hostname = excluded.hostname,
           ip_address = COALESCE(excluded.ip_address, workers.ip_address),
           shards_count = excluded.shards_count,
           contexts_per_shard = excluded.contexts_per_shard,
           status = excluded.status,
           ram_free_mb = COALESCE(excluded.ram_free_mb, workers.ram_free_mb),
           cpu_load_pct = COALESCE(excluded.cpu_load_pct, workers.cpu_load_pct),
           last_heartbeat_at = excluded.last_heartbeat_at`
      )
      .run(
        worker.id,
        worker.hostname,
        worker.ipAddress ?? null,
        worker.shardsCount,
        worker.contextsPerShard,
        worker.status,
        worker.ramFreeMb ?? null,
        worker.cpuLoadPct ?? null,
        now
      );
  }

  markWorkerOffline(workerId: string): void {
    this.db
      .prepare(`UPDATE workers SET status = 'OFFLINE', last_heartbeat_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), workerId);
  }

  listWorkers(): WorkerInfoDto[] {
    const rows = toPlainRows(
      this.db.prepare('SELECT * FROM workers ORDER BY status DESC, id ASC').all()
    );
    return rows.map((r) => ({
      id: String(r.id),
      hostname: String(r.hostname),
      ipAddress: r.ip_address ? String(r.ip_address) : null,
      shardsCount: Number(r.shards_count),
      contextsPerShard: Number(r.contexts_per_shard),
      status: (r.status === 'ONLINE' ? 'ONLINE' : 'OFFLINE') as 'ONLINE' | 'OFFLINE',
      ramFreeMb: r.ram_free_mb !== null && r.ram_free_mb !== undefined ? Number(r.ram_free_mb) : null,
      cpuLoadPct: r.cpu_load_pct !== null && r.cpu_load_pct !== undefined ? Number(r.cpu_load_pct) : null,
      lastHeartbeatAt: String(r.last_heartbeat_at),
    }));
  }

  // ---- Run Logs ----

  appendLogs(entries: SessionLogPayload[]): RunLogEntryDto[] {
    if (entries.length === 0) return [];
    const persisted: RunLogEntryDto[] = [];
    withTransaction(this.db, () => {
      const stmt = this.db.prepare(
        `INSERT INTO run_logs (
           id, run_id, session_run_id, login_label, worker_id, shard_id,
           level, stage, code, source, url, selector, stack, message, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const e of entries) {
        const id = crypto.randomUUID();
        const createdAt = new Date(e.timestamp).toISOString();
        stmt.run(
          id,
          e.runId,
          e.sessionRunId ?? null,
          e.loginLabel ?? null,
          e.workerId ?? null,
          e.shardId ?? null,
          e.level,
          e.stage,
          e.code ?? null,
          e.source ?? null,
          e.url ?? null,
          e.selector ?? null,
          e.stack ?? null,
          e.message,
          createdAt
        );
        persisted.push({
          id,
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
          createdAt,
        });
      }
    });
    return persisted;
  }

  listRunLogs(runId: string, opts?: { level?: LogLevel; limit?: number }): RunLogEntryDto[] {
    const limit = Math.min(1000, Math.max(1, opts?.limit ?? 300));
    const rows = opts?.level
      ? toPlainRows(
          this.db
            .prepare(
              `SELECT * FROM run_logs WHERE run_id = ? AND level = ? ORDER BY created_at DESC LIMIT ?`
            )
            .all(runId, opts.level, limit)
        )
      : toPlainRows(
          this.db
            .prepare(`SELECT * FROM run_logs WHERE run_id = ? ORDER BY created_at DESC LIMIT ?`)
            .all(runId, limit)
        );

    return rows.map((r) => ({
      id: String(r.id),
      runId: String(r.run_id),
      sessionRunId: r.session_run_id ? String(r.session_run_id) : null,
      loginLabel: r.login_label ? String(r.login_label) : null,
      workerId: r.worker_id ? String(r.worker_id) : null,
      shardId: r.shard_id !== null && r.shard_id !== undefined ? Number(r.shard_id) : null,
      level: String(r.level) as LogLevel,
      stage: String(r.stage) as LogStage,
      code: r.code ? String(r.code) : null,
      source: r.source ? String(r.source) : null,
      url: r.url ? String(r.url) : null,
      selector: r.selector ? String(r.selector) : null,
      stack: r.stack ? String(r.stack) : null,
      message: String(r.message),
      createdAt: String(r.created_at),
    }));
  }

  clearRunLogs(runId: string): number {
    const info = this.db.prepare('DELETE FROM run_logs WHERE run_id = ?').run(runId);
    return Number(info.changes);
  }
}
