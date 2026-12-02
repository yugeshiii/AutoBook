import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computePercentiles,
  formatAadhaar,
  generateValidAadhaarFrom11Digits,
  isValidUpiVpa,
  runPreFlightValidation,
  validateAadhaar,
  validateCustomerFields,
  type CustomerDto,
  type LoginDto,
} from '../index.js';

function makeLogin(overrides: Partial<LoginDto> = {}): LoginDto {
  return {
    id: 'l1',
    runId: 'r1',
    label: 'Batch-01',
    username: 'user1',
    hasPassword: true,
    upiId: 'user1@okhdfcbank',
    priority: 1,
    isBackup: false,
    assignedWorkerId: null,
    proxyUrl: null,
    notes: null,
    customerCount: 1,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeCustomer(overrides: Partial<CustomerDto> = {}): CustomerDto {
  return {
    id: 'c1',
    runId: 'r1',
    loginId: 'l1',
    slotOrder: 1,
    fullName: 'Aarav Sharma',
    age: 30,
    gender: 'M',
    idType: 'AADHAAR',
    idNumberMasked: '********1234',
    hasIdNumber: true,
    idNumberHash: 'hash-1',
    phone: '9876543210',
    extraFields: {},
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

test('isValidUpiVpa validates standard VPAs and rejects invalid ones', () => {
  assert.equal(isValidUpiVpa('rahul.sharma@okhdfcbank'), true);
  assert.equal(isValidUpiVpa('9876543210@ybl'), true);
  assert.equal(isValidUpiVpa('invalid-upi'), false);
  assert.equal(isValidUpiVpa('@okaxis'), false);
  assert.equal(isValidUpiVpa('a@b'), false);
});

test('runPreFlightValidation passes on valid 4-customer batch', () => {
  const logins = [makeLogin()];
  const customers = [1, 2, 3, 4].map((n) =>
    makeCustomer({ id: `c${n}`, slotOrder: n, idNumberHash: `h${n}` })
  );
  const res = runPreFlightValidation(logins, customers);
  assert.equal(res.valid, true);
  assert.equal(res.errors.length, 0);
  assert.equal(res.stats.assignedCustomers, 4);
});

test('runPreFlightValidation rejects >4 customers on a single login and bad UPI', () => {
  const logins = [makeLogin({ upiId: 'not-a-upi' })];
  const customers = [1, 2, 3, 4, 5].map((n) =>
    makeCustomer({ id: `c${n}`, slotOrder: Math.min(4, n), idNumberHash: `h${n}` })
  );
  const res = runPreFlightValidation(logins, customers);
  assert.equal(res.valid, false);
  const codes = new Set(res.errors.map((e) => e.code));
  assert.ok(codes.has('EXCEEDS_MAX_4_CUSTOMERS'));
  assert.ok(codes.has('INVALID_UPI_ID'));
  assert.ok(codes.has('INSUFFICIENT_LOGIN_CAPACITY'));
});

test('computePercentiles computes min/p50/p95/max accurately', () => {
  const p = computePercentiles([10, 20, 30, 40, 50, 100]);
  assert.equal(p.count, 6);
  assert.equal(p.minMs, 10);
  assert.equal(p.maxMs, 100);
  assert.ok(p.p50Ms !== null && p.p50Ms >= 20 && p.p50Ms <= 40);
});

test('validateAadhaar enforces 12 digits, first digit 2-9, and Verhoeff checksum', () => {
  const valid1 = generateValidAadhaarFrom11Digits('23456789012');
  assert.equal(validateAadhaar(valid1).valid, true);
  assert.equal(validateAadhaar(formatAadhaar(valid1)).valid, true);

  // Flip the last digit -> Verhoeff checksum MUST fail
  const lastDigit = Number(valid1[11]);
  const corrupted = `${valid1.slice(0, 11)}${(lastDigit + 1) % 10}`;
  assert.equal(validateAadhaar(corrupted).valid, false);
  assert.match(validateAadhaar(corrupted).error ?? '', /checksum/i);

  // Adjacent transposition -> Verhoeff checksum MUST fail
  const swapped = `${valid1.slice(0, 4)}${valid1[5]}${valid1[4]}${valid1.slice(6)}`;
  assert.equal(validateAadhaar(swapped).valid, false);

  // Starts with 0 or 1 -> rejected
  assert.equal(validateAadhaar('123456789012').valid, false);
  assert.equal(validateAadhaar('023456789012').valid, false);

  // Wrong length -> rejected
  assert.equal(validateAadhaar('2345678901').valid, false);
});

test('validateCustomerFields enforces integer age, Gender M/F/T, and valid Aadhaar', () => {
  const validAadhaar = generateValidAadhaarFrom11Digits('34567890123');
  assert.equal(
    validateCustomerFields({
      fullName: 'Ananya Rao',
      age: 28,
      gender: 'T',
      idType: 'AADHAAR',
      idNumber: validAadhaar,
    }).valid,
    true
  );

  const invalid = validateCustomerFields({
    fullName: 'A',
    age: 28.5,
    gender: 'O',
    idType: 'AADHAAR',
    idNumber: '123456789012',
  });
  assert.equal(invalid.valid, false);
  assert.ok(invalid.errors.fullName);
  assert.ok(invalid.errors.age);
  assert.ok(invalid.errors.gender);
  assert.ok(invalid.errors.idNumber);
});
