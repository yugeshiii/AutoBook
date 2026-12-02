import {
  CustomerDto,
  GenderSchema,
  LatencyPercentiles,
  LoginDto,
  MAX_CUSTOMERS_PER_LOGIN,
  PreFlightValidationResult,
  ValidationIssue,
} from '../types/domain.js';
import { validateAadhaar } from './aadhaar.js';

export const UPI_VPA_REGEX = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z]{2,64}$/;
export const PHONE_REGEX = /^[6-9]\d{9}$/;

export interface CustomerFieldValidation {
  valid: boolean;
  errors: Partial<Record<'fullName' | 'age' | 'gender' | 'idNumber' | 'phone', string>>;
}

export function validateCustomerFields(input: {
  fullName: string;
  age: number;
  gender: string;
  idType?: string;
  idNumber: string;
  phone?: string | null;
}): CustomerFieldValidation {
  const errors: CustomerFieldValidation['errors'] = {};

  const trimmedName = input.fullName.trim();
  if (trimmedName.length < 2) {
    errors.fullName = 'Enter the full name as on the ID proof (at least 2 characters).';
  } else if (trimmedName.length > 100) {
    errors.fullName = 'Full name must be 100 characters or fewer.';
  }

  if (!Number.isInteger(input.age) || input.age < 1 || input.age > 120) {
    errors.age = 'Age must be a whole number between 1 and 120.';
  }

  if (!GenderSchema.safeParse(input.gender).success) {
    errors.gender = 'Gender must be M (Male), F (Female), or T (Transgender).';
  }

  const idType = (input.idType ?? 'AADHAAR').toUpperCase();
  if (idType === 'AADHAAR') {
    const aadhaar = validateAadhaar(input.idNumber);
    if (!aadhaar.valid) {
      errors.idNumber = aadhaar.error;
    }
  } else if (input.idNumber.trim().length < 4) {
    errors.idNumber = 'ID proof number must be at least 4 characters.';
  }

  if (input.phone && input.phone.trim() && !PHONE_REGEX.test(input.phone.trim())) {
    errors.phone = 'Enter a valid 10-digit mobile number starting with 6–9.';
  }

  return { valid: Object.keys(errors).length === 0, errors };
}

export function isValidUpiVpa(upiId: string): boolean {
  return UPI_VPA_REGEX.test(upiId.trim());
}

export function normalizeIdNumber(idNumber: string): string {
  return idNumber.trim().replace(/\s+/g, '').toUpperCase();
}

export function maskSecret(value: string, visibleTail = 4): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.length <= visibleTail) return '*'.repeat(trimmed.length);
  return `${'*'.repeat(Math.max(4, trimmed.length - visibleTail))}${trimmed.slice(-visibleTail)}`;
}

export function runPreFlightValidation(
  logins: LoginDto[],
  customers: CustomerDto[]
): PreFlightValidationResult {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];

  const activeLogins = logins.filter((l) => !l.isBackup);
  const backupLogins = logins.filter((l) => l.isBackup);
  const customersByLogin = new Map<string, CustomerDto[]>();
  const seenUsernames = new Set<string>();
  const seenIdHashes = new Set<string>();

  for (const c of customers) {
    if (c.loginId) {
      const list = customersByLogin.get(c.loginId) ?? [];
      list.push(c);
      customersByLogin.set(c.loginId, list);
    }

    if (!c.fullName || c.fullName.trim().length < 2) {
      errors.push({
        severity: 'error',
        code: 'INVALID_NAME',
        entityType: 'customer',
        entityId: c.id,
        field: 'fullName',
        message: `Customer "${c.fullName || c.id}" has an invalid full name (min 2 chars).`,
      });
    } else if (c.fullName !== c.fullName.trim()) {
      warnings.push({
        severity: 'warning',
        code: 'TRAILING_WHITESPACE',
        entityType: 'customer',
        entityId: c.id,
        field: 'fullName',
        message: `Customer "${c.fullName.trim()}" has leading/trailing spaces.`,
      });
    }

    if (!Number.isInteger(c.age) || c.age < 1 || c.age > 120) {
      errors.push({
        severity: 'error',
        code: 'INVALID_AGE',
        entityType: 'customer',
        entityId: c.id,
        field: 'age',
        message: `Customer "${c.fullName}" has invalid integer age (${c.age}).`,
      });
    }

    if (!GenderSchema.safeParse(c.gender).success) {
      errors.push({
        severity: 'error',
        code: 'INVALID_GENDER',
        entityType: 'customer',
        entityId: c.id,
        field: 'gender',
        message: `Customer "${c.fullName}" has invalid gender "${c.gender}" (expected M, F, or T).`,
      });
    }

    if (c.idNumberValid === false) {
      errors.push({
        severity: 'error',
        code: 'INVALID_AADHAAR',
        entityType: 'customer',
        entityId: c.id,
        field: 'idNumber',
        message: `Customer "${c.fullName}" has an invalid Aadhaar number (failed 12-digit / Verhoeff checksum).`,
      });
    }

    if (!c.hasIdNumber) {
      errors.push({
        severity: 'error',
        code: 'MISSING_ID_NUMBER',
        entityType: 'customer',
        entityId: c.id,
        field: 'idNumber',
        message: `Customer "${c.fullName}" is missing an ID number (or PII was purged).`,
      });
    } else if (seenIdHashes.has(c.idNumberHash)) {
      errors.push({
        severity: 'error',
        code: 'DUPLICATE_ID_NUMBER',
        entityType: 'customer',
        entityId: c.id,
        field: 'idNumber',
        message: `Duplicate ID number detected for customer "${c.fullName}".`,
      });
    } else {
      seenIdHashes.add(c.idNumberHash);
    }

    if (c.phone && c.phone.trim() && !PHONE_REGEX.test(c.phone.trim())) {
      warnings.push({
        severity: 'warning',
        code: 'INVALID_PHONE',
        entityType: 'customer',
        entityId: c.id,
        field: 'phone',
        message: `Customer "${c.fullName}" phone "${c.phone}" does not match 10-digit Indian mobile format.`,
      });
    }
  }

  for (const login of logins) {
    const key = login.username.trim().toLowerCase();
    if (!key) {
      errors.push({
        severity: 'error',
        code: 'MISSING_USERNAME',
        entityType: 'login',
        entityId: login.id,
        field: 'username',
        message: `Login "${login.label}" is missing a username.`,
      });
    } else if (seenUsernames.has(key)) {
      errors.push({
        severity: 'error',
        code: 'DUPLICATE_USERNAME',
        entityType: 'login',
        entityId: login.id,
        field: 'username',
        message: `Duplicate login username "${login.username}".`,
      });
    } else {
      seenUsernames.add(key);
    }

    if (!login.hasPassword) {
      errors.push({
        severity: 'error',
        code: 'MISSING_PASSWORD',
        entityType: 'login',
        entityId: login.id,
        field: 'password',
        message: `Login "${login.label}" is missing a password (or credentials were purged).`,
      });
    }

    if (!isValidUpiVpa(login.upiId)) {
      errors.push({
        severity: 'error',
        code: 'INVALID_UPI_ID',
        entityType: 'login',
        entityId: login.id,
        field: 'upiId',
        message: `Login "${login.label}" has an invalid UPI ID ("${login.upiId}"). Expected format: name@bank.`,
      });
    }

    const assigned = customersByLogin.get(login.id) ?? [];
    if (assigned.length > MAX_CUSTOMERS_PER_LOGIN) {
      errors.push({
        severity: 'error',
        code: 'EXCEEDS_MAX_4_CUSTOMERS',
        entityType: 'login',
        entityId: login.id,
        message: `Login "${login.label}" has ${assigned.length} customers assigned (max ${MAX_CUSTOMERS_PER_LOGIN}).`,
      });
    }

    if (login.isBackup && assigned.length > 0) {
      errors.push({
        severity: 'error',
        code: 'BACKUP_LOGIN_HAS_CUSTOMERS',
        entityType: 'login',
        entityId: login.id,
        message: `Backup login "${login.label}" should not have customers directly assigned.`,
      });
    }

    if (!login.isBackup && assigned.length === 0) {
      warnings.push({
        severity: 'warning',
        code: 'EMPTY_ACTIVE_LOGIN',
        entityType: 'login',
        entityId: login.id,
        message: `Active login "${login.label}" has 0 customers assigned (will be skipped during staging).`,
      });
    }
  }

  const assignedCustomers = customers.filter((c) => c.loginId !== null).length;
  const unassignedCustomers = customers.length - assignedCustomers;
  const totalCapacity = activeLogins.length * MAX_CUSTOMERS_PER_LOGIN;

  if (unassignedCustomers > 0) {
    errors.push({
      severity: 'error',
      code: 'UNASSIGNED_CUSTOMERS',
      entityType: 'run',
      message: `${unassignedCustomers} customer(s) are not yet assigned to any login.`,
    });
  }

  if (customers.length > totalCapacity) {
    errors.push({
      severity: 'error',
      code: 'INSUFFICIENT_LOGIN_CAPACITY',
      entityType: 'run',
      message: `${customers.length} customers require at least ${Math.ceil(customers.length / MAX_CUSTOMERS_PER_LOGIN)} active logins (currently ${activeLogins.length}, capacity ${totalCapacity}).`,
    });
  }

  if (activeLogins.length === 0) {
    errors.push({
      severity: 'error',
      code: 'NO_ACTIVE_LOGINS',
      entityType: 'run',
      message: 'Add at least 1 active login before staging.',
    });
  }

  if (backupLogins.length === 0 && activeLogins.length >= 10) {
    warnings.push({
      severity: 'warning',
      code: 'NO_BACKUP_LOGINS',
      entityType: 'run',
      message: 'No backup logins configured. Consider adding 2–5 spare logins in case an account fails during staging.',
    });
  }

  return {
    valid: errors.length === 0,
    checkedAt: new Date().toISOString(),
    stats: {
      activeLogins: activeLogins.length,
      backupLogins: backupLogins.length,
      totalCustomers: customers.length,
      assignedCustomers,
      unassignedCustomers,
      totalCapacity,
    },
    errors,
    warnings,
  };
}

export function computePercentiles(samples: number[]): LatencyPercentiles {
  if (samples.length === 0) {
    return { count: 0, minMs: null, p50Ms: null, p95Ms: null, maxMs: null };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
  return {
    count: sorted.length,
    minMs: sorted[0],
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    maxMs: sorted[sorted.length - 1],
  };
}
