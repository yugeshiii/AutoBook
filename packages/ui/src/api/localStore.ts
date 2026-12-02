import {
  BurstConfigSchema,
  DEFAULT_BURST_CONFIG,
  DEFAULT_SITE_CONFIG,
  GenderSchema,
  generateValidAadhaarFrom11Digits,
  maskAadhaar,
  MAX_CUSTOMERS_PER_LOGIN,
  runPreFlightValidation,
  sanitizeAadhaar,
  SiteConfigSchema,
  validateAadhaar,
  validateCustomerFields,
  type BurstConfig,
  type CustomerDto,
  type Gender,
  type LoginDto,
  type PreFlightValidationResult,
  type RunDto,
  type SiteConfig,
} from '@autobook/shared';

const STORAGE_KEY = 'autobook:local-data:v1';

export interface LocalLoginRecord {
  id: string;
  runId: string;
  label: string;
  username: string;
  password: string;
  upiId: string;
  priority: number;
  isBackup: boolean;
  proxyUrl: string | null;
  notes: string | null;
  createdAt: string;
}

export interface LocalCustomerRecord {
  id: string;
  runId: string;
  loginId: string | null;
  slotOrder: number | null;
  fullName: string;
  age: number;
  gender: Gender;
  idType: 'AADHAAR';
  idNumber: string; // Stored locally only in browser localStorage
  phone: string | null;
  createdAt: string;
}

export interface LocalDbSnapshot {
  version: 1;
  runs: RunDto[];
  logins: LocalLoginRecord[];
  customers: LocalCustomerRecord[];
}

function makeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `id-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function createDefaultSnapshot(): LocalDbSnapshot {
  const now = new Date().toISOString();
  return {
    version: 1,
    runs: [
      {
        id: makeId(),
        name: 'Booking Batch — Local Prep',
        adapterName: 'mock',
        targetUrl: 'http://127.0.0.1:4100',
        scheduledAt: null,
        status: 'DRAFT',
        burstConfig: { ...DEFAULT_BURST_CONFIG },
        siteConfig: { ...DEFAULT_SITE_CONFIG },
        createdAt: now,
        updatedAt: now,
      },
    ],
    logins: [],
    customers: [],
  };
}

function readDb(): LocalDbSnapshot {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      const initial = createDefaultSnapshot();
      writeDb(initial);
      return initial;
    }
    const parsed = JSON.parse(raw) as Partial<LocalDbSnapshot>;
    if (!Array.isArray(parsed.runs) || parsed.runs.length === 0) {
      const initial = createDefaultSnapshot();
      writeDb(initial);
      return initial;
    }
    return {
      version: 1,
      runs: parsed.runs,
      logins: Array.isArray(parsed.logins) ? parsed.logins : [],
      customers: Array.isArray(parsed.customers) ? parsed.customers : [],
    };
  } catch {
    const fallback = createDefaultSnapshot();
    writeDb(fallback);
    return fallback;
  }
}

function writeDb(db: LocalDbSnapshot): void {
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
}

function toLoginDto(record: LocalLoginRecord, customerCount: number): LoginDto {
  return {
    id: record.id,
    runId: record.runId,
    label: record.label,
    username: record.username,
    hasPassword: Boolean(record.password),
    upiId: record.upiId,
    priority: record.priority,
    isBackup: record.isBackup,
    assignedWorkerId: null,
    proxyUrl: record.proxyUrl,
    notes: record.notes,
    customerCount,
    createdAt: record.createdAt,
  };
}

function toCustomerDto(record: LocalCustomerRecord): CustomerDto {
  const aadhaar = validateAadhaar(record.idNumber);
  return {
    id: record.id,
    runId: record.runId,
    loginId: record.loginId,
    slotOrder: record.slotOrder,
    fullName: record.fullName,
    age: record.age,
    gender: record.gender,
    idType: record.idType,
    idNumberMasked: record.idNumber ? maskAadhaar(record.idNumber) : '',
    hasIdNumber: Boolean(record.idNumber),
    idNumberHash: `local:${record.runId}:${sanitizeAadhaar(record.idNumber)}`,
    idNumberValid: record.idNumber ? aadhaar.valid : false,
    phone: record.phone,
    extraFields: {},
    createdAt: record.createdAt,
  };
}

function nextFreeSlot(db: LocalDbSnapshot, loginId: string): number {
  const assigned = db.customers.filter((c) => c.loginId === loginId);
  if (assigned.length >= MAX_CUSTOMERS_PER_LOGIN) {
    throw new Error(`A login can have at most ${MAX_CUSTOMERS_PER_LOGIN} customers.`);
  }
  const used = new Set(assigned.map((c) => c.slotOrder));
  for (let slot = 1; slot <= MAX_CUSTOMERS_PER_LOGIN; slot += 1) {
    if (!used.has(slot)) return slot;
  }
  throw new Error(`A login can have at most ${MAX_CUSTOMERS_PER_LOGIN} customers.`);
}

function parseCsvLines(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let current: string[] = [];
  let field = '';
  let inQuotes = false;
  const clean = text.replace(/^\uFEFF/, '');

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"' && clean[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      current.push(field.trim());
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && clean[i + 1] === '\n') i += 1;
      current.push(field.trim());
      if (current.some((c) => c.length > 0)) rows.push(current);
      current = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || current.length > 0) {
    current.push(field.trim());
    if (current.some((c) => c.length > 0)) rows.push(current);
  }
  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''));
  return rows.slice(1).map((vals) => {
    const obj: Record<string, string> = {};
    headers.forEach((h, idx) => {
      if (h) obj[h] = vals[idx] ?? '';
    });
    return obj;
  });
}

function pick(row: Record<string, string>, keys: string[]): string {
  for (const k of keys) {
    if (row[k] !== undefined && row[k] !== '') return row[k];
  }
  return '';
}

export const localStore = {
  listRuns(): RunDto[] {
    return readDb().runs;
  },

  getRunDetail(runId: string): {
    run: RunDto;
    logins: LoginDto[];
    customers: CustomerDto[];
    rawCustomers: Record<string, LocalCustomerRecord>;
    rawLogins: Record<string, LocalLoginRecord>;
  } {
    const db = readDb();
    const run = db.runs.find((r) => r.id === runId) ?? db.runs[0];
    const runCustomers = db.customers.filter((c) => c.runId === run.id);
    const counts = new Map<string, number>();
    for (const c of runCustomers) {
      if (c.loginId) counts.set(c.loginId, (counts.get(c.loginId) ?? 0) + 1);
    }

    const runLogins = db.logins
      .filter((l) => l.runId === run.id)
      .sort((a, b) => Number(a.isBackup) - Number(b.isBackup) || a.priority - b.priority || a.label.localeCompare(b.label));

    const rawCustomers: Record<string, LocalCustomerRecord> = {};
    for (const c of runCustomers) rawCustomers[c.id] = c;

    const rawLogins: Record<string, LocalLoginRecord> = {};
    for (const l of runLogins) rawLogins[l.id] = l;

    return {
      run,
      logins: runLogins.map((l) => toLoginDto(l, counts.get(l.id) ?? 0)),
      customers: runCustomers
        .sort((a, b) => (a.loginId ?? 'zzzz').localeCompare(b.loginId ?? 'zzzz') || (a.slotOrder ?? 99) - (b.slotOrder ?? 99))
        .map(toCustomerDto),
      rawCustomers,
      rawLogins,
    };
  },

  createRun(input: {
    name: string;
    adapterName: 'mock' | 'live';
    targetUrl: string;
    burstConfig?: Partial<BurstConfig>;
    siteConfig?: Partial<SiteConfig>;
  }): RunDto {
    const db = readDb();
    const now = new Date().toISOString();
    const run: RunDto = {
      id: makeId(),
      name: input.name.trim(),
      adapterName: input.adapterName,
      targetUrl: input.targetUrl.trim(),
      scheduledAt: null,
      status: 'DRAFT',
      burstConfig: BurstConfigSchema.parse({ ...DEFAULT_BURST_CONFIG, ...(input.burstConfig ?? {}) }),
      siteConfig: SiteConfigSchema.parse({ ...DEFAULT_SITE_CONFIG, ...(input.siteConfig ?? {}) }),
      createdAt: now,
      updatedAt: now,
    };
    db.runs.unshift(run);
    writeDb(db);
    return run;
  },

  updateRun(
    runId: string,
    patch: Partial<{ name: string; adapterName: 'mock' | 'live'; targetUrl: string; burstConfig: Partial<BurstConfig>; siteConfig: Partial<SiteConfig> }>
  ): RunDto {
    const db = readDb();
    const idx = db.runs.findIndex((r) => r.id === runId);
    if (idx === -1) throw new Error('Run not found.');
    const cur = db.runs[idx];
    const updated: RunDto = {
      ...cur,
      name: patch.name !== undefined ? patch.name.trim() : cur.name,
      adapterName: patch.adapterName ?? cur.adapterName,
      targetUrl: patch.targetUrl !== undefined ? patch.targetUrl.trim() : cur.targetUrl,
      burstConfig: patch.burstConfig ? BurstConfigSchema.parse({ ...cur.burstConfig, ...patch.burstConfig }) : cur.burstConfig,
      siteConfig: patch.siteConfig ? SiteConfigSchema.parse({ ...cur.siteConfig, ...patch.siteConfig }) : cur.siteConfig,
      updatedAt: new Date().toISOString(),
    };
    db.runs[idx] = updated;
    writeDb(db);
    return updated;
  },

  deleteRun(runId: string): void {
    const db = readDb();
    db.runs = db.runs.filter((r) => r.id !== runId);
    db.logins = db.logins.filter((l) => l.runId !== runId);
    db.customers = db.customers.filter((c) => c.runId !== runId);
    if (db.runs.length === 0) {
      writeDb(createDefaultSnapshot());
      return;
    }
    writeDb(db);
  },

  createLogin(
    runId: string,
    input: { label: string; username: string; password: string; upiId: string; priority?: number; isBackup?: boolean; notes?: string | null }
  ): LoginDto {
    const db = readDb();
    const uname = input.username.trim();
    if (db.logins.some((l) => l.runId === runId && l.username.toLowerCase() === uname.toLowerCase())) {
      throw new Error(`Username "${uname}" already exists in this run.`);
    }
    const rec: LocalLoginRecord = {
      id: makeId(),
      runId,
      label: input.label.trim(),
      username: uname,
      password: input.password,
      upiId: input.upiId.trim(),
      priority: input.priority ?? db.logins.filter((l) => l.runId === runId).length + 1,
      isBackup: Boolean(input.isBackup),
      proxyUrl: null,
      notes: input.notes ?? null,
      createdAt: new Date().toISOString(),
    };
    db.logins.push(rec);
    writeDb(db);
    return toLoginDto(rec, 0);
  },

  updateLogin(
    loginId: string,
    patch: Partial<{ label: string; username: string; password: string; upiId: string; priority: number; isBackup: boolean; notes: string | null }>
  ): void {
    const db = readDb();
    const idx = db.logins.findIndex((l) => l.id === loginId);
    if (idx === -1) throw new Error('Login not found.');
    const cur = db.logins[idx];
    db.logins[idx] = {
      ...cur,
      label: patch.label !== undefined ? patch.label.trim() : cur.label,
      username: patch.username !== undefined ? patch.username.trim() : cur.username,
      password: patch.password !== undefined && patch.password !== '' ? patch.password : cur.password,
      upiId: patch.upiId !== undefined ? patch.upiId.trim() : cur.upiId,
      priority: patch.priority !== undefined ? patch.priority : cur.priority,
      isBackup: patch.isBackup !== undefined ? patch.isBackup : cur.isBackup,
      notes: patch.notes !== undefined ? patch.notes : cur.notes,
    };
    writeDb(db);
  },

  deleteLogin(loginId: string): void {
    const db = readDb();
    db.logins = db.logins.filter((l) => l.id !== loginId);
    db.customers = db.customers.map((c) => (c.loginId === loginId ? { ...c, loginId: null, slotOrder: null } : c));
    writeDb(db);
  },

  createCustomer(
    runId: string,
    input: { loginId?: string | null; fullName: string; age: number; gender: Gender; idNumber: string; phone?: string | null }
  ): CustomerDto {
    const check = validateCustomerFields({
      fullName: input.fullName,
      age: input.age,
      gender: input.gender,
      idType: 'AADHAAR',
      idNumber: input.idNumber,
      phone: input.phone,
    });
    if (!check.valid) {
      throw new Error(Object.values(check.errors)[0] ?? 'Invalid customer fields.');
    }

    const db = readDb();
    const normalizedAadhaar = sanitizeAadhaar(input.idNumber);
    if (db.customers.some((c) => c.runId === runId && sanitizeAadhaar(c.idNumber) === normalizedAadhaar)) {
      throw new Error('A customer with this Aadhaar number already exists in this run.');
    }

    const loginId = input.loginId || null;
    const slotOrder = loginId ? nextFreeSlot(db, loginId) : null;

    const rec: LocalCustomerRecord = {
      id: makeId(),
      runId,
      loginId,
      slotOrder,
      fullName: input.fullName.trim(),
      age: input.age,
      gender: GenderSchema.parse(input.gender),
      idType: 'AADHAAR',
      idNumber: normalizedAadhaar,
      phone: input.phone ? input.phone.trim() : null,
      createdAt: new Date().toISOString(),
    };
    db.customers.push(rec);
    writeDb(db);
    return toCustomerDto(rec);
  },

  updateCustomer(
    customerId: string,
    patch: Partial<{ loginId: string | null; fullName: string; age: number; gender: Gender; idNumber: string; phone: string | null }>
  ): void {
    const db = readDb();
    const idx = db.customers.findIndex((c) => c.id === customerId);
    if (idx === -1) throw new Error('Customer not found.');
    const cur = db.customers[idx];

    const nextFullName = patch.fullName !== undefined ? patch.fullName.trim() : cur.fullName;
    const nextAge = patch.age !== undefined ? patch.age : cur.age;
    const nextGender = patch.gender !== undefined ? GenderSchema.parse(patch.gender) : cur.gender;
    const nextIdNumber = patch.idNumber !== undefined ? sanitizeAadhaar(patch.idNumber) : cur.idNumber;
    const nextPhone = patch.phone !== undefined ? (patch.phone ? patch.phone.trim() : null) : cur.phone;

    const check = validateCustomerFields({
      fullName: nextFullName,
      age: nextAge,
      gender: nextGender,
      idType: 'AADHAAR',
      idNumber: nextIdNumber,
      phone: nextPhone,
    });
    if (!check.valid) {
      throw new Error(Object.values(check.errors)[0] ?? 'Invalid customer fields.');
    }

    if (
      db.customers.some(
        (c) => c.id !== customerId && c.runId === cur.runId && sanitizeAadhaar(c.idNumber) === nextIdNumber
      )
    ) {
      throw new Error('Another customer in this run already has this Aadhaar number.');
    }

    const nextLoginId = patch.loginId !== undefined ? patch.loginId : cur.loginId;
    let nextSlot = cur.slotOrder;
    if (nextLoginId === null) {
      nextSlot = null;
    } else if (nextLoginId !== cur.loginId) {
      const target = db.logins.find((l) => l.id === nextLoginId);
      if (!target) throw new Error('Target login not found.');
      if (target.isBackup) throw new Error('Cannot directly assign customers to a backup login.');
      nextSlot = nextFreeSlot(db, nextLoginId);
    }

    db.customers[idx] = {
      ...cur,
      loginId: nextLoginId,
      slotOrder: nextSlot,
      fullName: nextFullName,
      age: nextAge,
      gender: nextGender,
      idNumber: nextIdNumber,
      phone: nextPhone,
    };
    writeDb(db);
  },

  deleteCustomer(customerId: string): void {
    const db = readDb();
    db.customers = db.customers.filter((c) => c.id !== customerId);
    writeDb(db);
  },

  assignCustomer(customerId: string, loginId: string | null): void {
    this.updateCustomer(customerId, { loginId });
  },

  autoFillUnassigned(runId: string): { assignedCount: number; remainingUnassigned: number } {
    const db = readDb();
    const activeLogins = db.logins
      .filter((l) => l.runId === runId && !l.isBackup)
      .sort((a, b) => a.priority - b.priority || a.label.localeCompare(b.label));
    const unassigned = db.customers.filter((c) => c.runId === runId && c.loginId === null);

    let cursor = 0;
    let assignedCount = 0;
    for (const login of activeLogins) {
      const used = new Set(db.customers.filter((c) => c.loginId === login.id).map((c) => c.slotOrder));
      for (let slot = 1; slot <= MAX_CUSTOMERS_PER_LOGIN && cursor < unassigned.length; slot += 1) {
        if (used.has(slot)) continue;
        const cust = unassigned[cursor++];
        cust.loginId = login.id;
        cust.slotOrder = slot;
        assignedCount += 1;
      }
    }
    writeDb(db);
    return { assignedCount, remainingUnassigned: unassigned.length - assignedCount };
  },

  validateRun(runId: string): PreFlightValidationResult {
    const { logins, customers } = this.getRunDetail(runId);
    return runPreFlightValidation(logins, customers);
  },

  purgeRunPii(runId: string): { purgedLogins: number; purgedCustomers: number } {
    const db = readDb();
    let purgedLogins = 0;
    let purgedCustomers = 0;
    db.logins = db.logins.map((l) => {
      if (l.runId !== runId) return l;
      purgedLogins += 1;
      return { ...l, password: '' };
    });
    db.customers = db.customers.map((c) => {
      if (c.runId !== runId) return c;
      purgedCustomers += 1;
      return { ...c, idNumber: '', phone: null };
    });
    writeDb(db);
    return { purgedLogins, purgedCustomers };
  },

  importCsv(
    runId: string,
    kind: 'logins' | 'customers',
    csvText: string
  ): { importedCount: number; skippedCount: number; errors: Array<{ rowNumber: number; message: string }> } {
    const rows = parseCsvLines(csvText);
    const errors: Array<{ rowNumber: number; message: string }> = [];
    let importedCount = 0;

    if (kind === 'logins') {
      rows.forEach((row, i) => {
        const rowNumber = i + 2;
        const username = pick(row, ['username', 'user', 'login', 'email']);
        const password = pick(row, ['password', 'pass', 'pwd']);
        const upiId = pick(row, ['upi_id', 'upi', 'vpa']);
        const label = pick(row, ['label', 'batch', 'batch_label']) || `Batch-${String(i + 1).padStart(2, '0')}`;
        const priority = Number(pick(row, ['priority', 'rank'])) || i + 1;
        const isBackup = ['true', '1', 'yes'].includes(pick(row, ['is_backup', 'backup']).toLowerCase());
        try {
          if (!username || !password || !upiId) throw new Error('Missing username, password, or upi_id.');
          this.createLogin(runId, { label, username, password, upiId, priority, isBackup });
          importedCount += 1;
        } catch (err) {
          errors.push({ rowNumber, message: err instanceof Error ? err.message : String(err) });
        }
      });
    } else {
      const { logins } = this.getRunDetail(runId);
      const byLabel = new Map(logins.map((l) => [l.label.toLowerCase(), l.id]));
      const byUser = new Map(logins.map((l) => [l.username.toLowerCase(), l.id]));

      rows.forEach((row, i) => {
        const rowNumber = i + 2;
        const fullName = pick(row, ['full_name', 'fullname', 'name']);
        const age = Number.parseInt(pick(row, ['age']), 10);
        const genderRaw = pick(row, ['gender', 'sex']).toUpperCase();
        const idNumber = pick(row, ['id_number', 'aadhaar', 'aadhaar_number', 'id_proof', 'id']);
        const phone = pick(row, ['phone', 'mobile']) || null;
        const batchRef = pick(row, ['login_label', 'batch', 'login', 'username']);

        try {
          const gender = GenderSchema.parse(genderRaw);
          let loginId: string | null = null;
          if (batchRef) {
            loginId = byLabel.get(batchRef.toLowerCase()) ?? byUser.get(batchRef.toLowerCase()) ?? null;
            if (!loginId) throw new Error(`Login "${batchRef}" not found.`);
          }
          this.createCustomer(runId, { loginId, fullName, age, gender, idNumber, phone });
          importedCount += 1;
        } catch (err) {
          errors.push({ rowNumber, message: err instanceof Error ? err.message : String(err) });
        }
      });
    }

    return { importedCount, skippedCount: rows.length - importedCount, errors };
  },

  seedDemoData(runId: string): { logins: number; customers: number } {
    const createdIds: string[] = [];
    for (let i = 1; i <= 6; i += 1) {
      const pad = String(i).padStart(2, '0');
      const l = this.createLogin(runId, {
        label: `Batch-${pad}`,
        username: `demo_user_${pad}`,
        password: `DemoPass@${pad}`,
        upiId: `batch${pad}@okhdfcbank`,
        priority: i,
        isBackup: false,
      });
      createdIds.push(l.id);
    }
    this.createLogin(runId, {
      label: 'Backup-01',
      username: 'backup_user_01',
      password: 'BackupPass@01',
      upiId: 'backup01@ybl',
      priority: 99,
      isBackup: true,
    });

    const sampleNames = [
      'Aarav Sharma', 'Meera Sharma', 'Rohan Verma', 'Ananya Rao',
      'Vikram Nair', 'Kavya Iyer', 'Siddharth Menon', 'Diya Kapoor',
      'Arjun Deshmukh', 'Priya Kulkarni', 'Karan Malhotra', 'Neha Joshi',
      'Devansh Gupta', 'Ishita Banerjee', 'Pranav Reddy', 'Sanya Pillai',
      'Nikhil Bhatia', 'Tanvi Chawla', 'Aditya Joshi', 'Riya Sen',
    ];
    const genders: Gender[] = ['M', 'F', 'M', 'T', 'M', 'F', 'M', 'F'];
    let count = 0;
    for (let idx = 0; idx < sampleNames.length; idx += 1) {
      const batchIdx = Math.floor(idx / 4);
      const loginId = batchIdx < 4 ? createdIds[batchIdx] : null; // leave last 4 unassigned
      const aadhaar = generateValidAadhaarFrom11Digits(`2345678${String(1000 + idx).slice(-4)}`);
      this.createCustomer(runId, {
        loginId,
        fullName: sampleNames[idx],
        age: 21 + ((idx * 3) % 45),
        gender: genders[idx % genders.length],
        idNumber: aadhaar,
        phone: `98765${String(10000 + idx).slice(-5)}`,
      });
      count += 1;
    }
    return { logins: 7, customers: count };
  },

  exportRunJson(runId: string): string {
    const db = readDb();
    const run = db.runs.find((r) => r.id === runId);
    const logins = db.logins.filter((l) => l.runId === runId);
    const customers = db.customers.filter((c) => c.runId === runId);
    return JSON.stringify({ exportedAt: new Date().toISOString(), run, logins, customers }, null, 2);
  },

  exportCustomersCsv(runId: string): string {
    const { logins, rawCustomers } = this.getRunDetail(runId);
    const labelById = new Map(logins.map((l) => [l.id, l.label]));
    const lines = ['login_label,full_name,age,gender,id_type,id_number,phone'];
    for (const c of Object.values(rawCustomers)) {
      const label = c.loginId ? labelById.get(c.loginId) ?? '' : '';
      lines.push(
        [label, c.fullName, c.age, c.gender, c.idType, c.idNumber, c.phone ?? '']
          .map((v) => `"${String(v).replace(/"/g, '""')}"`)
          .join(',')
      );
    }
    return lines.join('\r\n');
  },

  getRawSnapshotForSync(runId: string) {
    const db = readDb();
    const run = db.runs.find((r) => r.id === runId);
    const logins = db.logins.filter((l) => l.runId === runId);
    const customers = db.customers.filter((c) => c.runId === runId);
    return { run, logins, customers };
  },
};
