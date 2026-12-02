import ExcelJS from 'exceljs';
import {
  generateValidAadhaarFrom11Digits,
  type RunReportDto,
} from '@autobook/shared';
import type { AutoBookRepository } from '../db/repository.js';

export interface ImportRowError {
  rowNumber: number;
  message: string;
}

export interface ImportSummary {
  importedCount: number;
  skippedCount: number;
  errors: ImportRowError[];
}

function normalizeHeader(h: string): string {
  return h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

function parseCsvText(csvText: string): Record<string, string>[] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let field = '';
  let inQuotes = false;

  const clean = csvText.replace(/^\uFEFF/, '');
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
      currentRow.push(field.trim());
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && clean[i + 1] === '\n') i += 1;
      currentRow.push(field.trim());
      if (currentRow.some((cell) => cell.length > 0)) {
        rows.push(currentRow);
      }
      currentRow = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || currentRow.length > 0) {
    currentRow.push(field.trim());
    if (currentRow.some((cell) => cell.length > 0)) {
      rows.push(currentRow);
    }
  }

  if (rows.length < 2) return [];
  const headers = rows[0].map(normalizeHeader);
  return rows.slice(1).map((vals) => {
    const obj: Record<string, string> = {};
    headers.forEach((h, idx) => {
      if (h) obj[h] = vals[idx] ?? '';
    });
    return obj;
  });
}

async function parseSpreadsheet(buffer: Buffer, filename: string): Promise<Record<string, string>[]> {
  const ext = filename.toLowerCase();
  if (ext.endsWith('.csv')) {
    return parseCsvText(buffer.toString('utf8'));
  }

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  const sheet = workbook.worksheets[0];
  if (!sheet || sheet.rowCount < 2) return [];

  const headers: string[] = [];
  sheet.getRow(1).eachCell((cell, colNumber) => {
    headers[colNumber] = normalizeHeader(String(cell.text ?? cell.value ?? ''));
  });

  const records: Record<string, string>[] = [];
  for (let r = 2; r <= sheet.rowCount; r += 1) {
    const row = sheet.getRow(r);
    const record: Record<string, string> = {};
    let hasData = false;
    headers.forEach((h, col) => {
      if (!h) return;
      const cell = row.getCell(col);
      const val = String(cell.text ?? cell.value ?? '').trim();
      if (val) hasData = true;
      record[h] = val;
    });
    if (hasData) records.push(record);
  }

  return records;
}

function pickField(record: Record<string, string>, aliases: string[]): string {
  for (const key of aliases) {
    if (record[key] !== undefined && record[key] !== '') {
      return record[key];
    }
  }
  return '';
}

export async function importLoginsFile(
  repo: AutoBookRepository,
  runId: string,
  buffer: Buffer,
  filename: string
): Promise<ImportSummary> {
  const rows = await parseSpreadsheet(buffer, filename);
  const errors: ImportRowError[] = [];
  let importedCount = 0;

  rows.forEach((row, idx) => {
    const rowNumber = idx + 2;
    const username = pickField(row, ['username', 'user', 'login', 'email', 'login_id']);
    const password = pickField(row, ['password', 'pass', 'pwd']);
    const upiId = pickField(row, ['upi_id', 'upi', 'vpa']);
    const label = pickField(row, ['label', 'batch', 'batch_label', 'name']) || `Batch-${String(idx + 1).padStart(2, '0')}`;
    const priorityRaw = pickField(row, ['priority', 'rank', 'order']);
    const backupRaw = pickField(row, ['is_backup', 'backup', 'spare']).toLowerCase();
    const proxyUrl = pickField(row, ['proxy_url', 'proxy']) || null;
    const notes = pickField(row, ['notes', 'note']) || null;

    if (!username || !password || !upiId) {
      errors.push({
        rowNumber,
        message: 'Missing required username, password, or upi_id.',
      });
      return;
    }

    try {
      repo.createLogin(runId, {
        label,
        username,
        password,
        upiId,
        priority: priorityRaw ? Number(priorityRaw) || idx + 1 : idx + 1,
        isBackup: backupRaw === '1' || backupRaw === 'true' || backupRaw === 'yes',
        proxyUrl,
        notes,
      });
      importedCount += 1;
    } catch (err) {
      errors.push({
        rowNumber,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  return {
    importedCount,
    skippedCount: rows.length - importedCount,
    errors,
  };
}

export async function importCustomersFile(
  repo: AutoBookRepository,
  runId: string,
  buffer: Buffer,
  filename: string
): Promise<ImportSummary> {
  const rows = await parseSpreadsheet(buffer, filename);
  const logins = repo.listLogins(runId);
  const loginByLabel = new Map<string, string>();
  const loginByUsername = new Map<string, string>();
  for (const l of logins) {
    loginByLabel.set(l.label.trim().toLowerCase(), l.id);
    loginByUsername.set(l.username.trim().toLowerCase(), l.id);
  }

  const errors: ImportRowError[] = [];
  let importedCount = 0;

  rows.forEach((row, idx) => {
    const rowNumber = idx + 2;
    const fullName = pickField(row, ['full_name', 'fullname', 'name', 'customer_name']);
    const ageRaw = pickField(row, ['age']);
    const gender = pickField(row, ['gender', 'sex']) || 'M';
    const idType = pickField(row, ['id_type', 'id_proof', 'proof_type']) || 'AADHAAR';
    const idNumber = pickField(row, ['id_number', 'id_no', 'id', 'aadhaar', 'proof_number']);
    const phone = pickField(row, ['phone', 'mobile', 'phone_number']) || null;
    const batchRef = pickField(row, ['login_label', 'batch', 'login', 'username', 'group']);

    const age = Number.parseInt(ageRaw, 10);
    if (!fullName || !Number.isInteger(age) || age < 1 || age > 120 || !idNumber) {
      errors.push({
        rowNumber,
        message: 'Missing/invalid full_name, age (1-120), or id_number.',
      });
      return;
    }

    let loginId: string | null = null;
    if (batchRef) {
      const key = batchRef.trim().toLowerCase();
      loginId = loginByLabel.get(key) ?? loginByUsername.get(key) ?? null;
      if (!loginId) {
        errors.push({
          rowNumber,
          message: `Referenced login/batch "${batchRef}" not found. Import logins first or leave blank to assign in UI.`,
        });
        return;
      }
    }

    try {
      repo.createCustomer(runId, {
        loginId,
        fullName,
        age,
        gender,
        idType,
        idNumber,
        phone,
      });
      importedCount += 1;
    } catch (err) {
      errors.push({
        rowNumber,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  return {
    importedCount,
    skippedCount: rows.length - importedCount,
    errors,
  };
}

export function generateLoginTemplateCsv(): string {
  return [
    'label,username,password,upi_id,priority,is_backup,notes',
    'Batch-01,demo_user_01,Pass@1234,customer01@okhdfcbank,1,false,Family A',
    'Batch-02,demo_user_02,Pass@1234,customer02@ybl,2,false,Family B',
    'Backup-01,backup_user_01,Pass@1234,backup01@okaxis,99,true,Spare login',
  ].join('\r\n');
}

export function generateCustomerTemplateCsv(): string {
  const a1 = generateValidAadhaarFrom11Digits('23456789011');
  const a2 = generateValidAadhaarFrom11Digits('23456789012');
  const a3 = generateValidAadhaarFrom11Digits('23456789013');
  const a4 = generateValidAadhaarFrom11Digits('23456789014');
  return [
    'login_label,full_name,age,gender,id_type,id_number,phone',
    `Batch-01,Aarav Sharma,32,M,AADHAAR,${a1},9876543210`,
    `Batch-01,Meera Sharma,29,F,AADHAAR,${a2},9876543210`,
    `Batch-02,Rohan Verma,41,M,AADHAAR,${a3},9876543211`,
    `,Priya Nair,27,T,AADHAAR,${a4},9876543212`,
  ].join('\r\n');
}

function csvEscape(value: string | number | boolean | null | undefined): string {
  const s = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function exportReportToCsv(report: RunReportDto): string {
  const headers = [
    'batch_label',
    'username',
    'upi_id',
    'customers',
    'worker_id',
    'shard_id',
    'state',
    'upi_submitted',
    'unlock_to_continue_ms',
    'unlock_to_payment_page_ms',
    'unlock_to_provider_ms',
    'unlock_to_upi_sent_ms',
    'error_code',
    'error_message',
  ];

  const lines = [headers.join(',')];
  for (const s of report.sessions) {
    const diff = (end: number | null) =>
      s.tUnlockMs !== null && end !== null ? end - s.tUnlockMs : '';
    lines.push(
      [
        s.loginLabel,
        s.username,
        s.upiId,
        s.customerCount,
        s.workerId,
        s.shardId,
        s.state,
        s.upiSubmittedFlag,
        diff(s.tContinueMs),
        diff(s.tPaymentPageMs),
        diff(s.tProviderMs),
        diff(s.tUpiSentMs),
        s.errorCode,
        s.errorMessage,
      ]
        .map(csvEscape)
        .join(',')
    );
  }
  return lines.join('\r\n');
}
