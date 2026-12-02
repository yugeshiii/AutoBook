// Official Verhoeff dihedral group D5 tables used by UIDAI for 12-digit Aadhaar checksums
const VERHOEFF_D: readonly (readonly number[])[] = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];

const VERHOEFF_P: readonly (readonly number[])[] = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

const VERHOEFF_INV: readonly number[] = [0, 4, 3, 2, 1, 5, 6, 7, 8, 9];

export interface AadhaarValidationResult {
  valid: boolean;
  normalized: string;
  formatted: string;
  error?: string;
}

export function sanitizeAadhaar(raw: string): string {
  return raw.replace(/[\s-]+/g, '').trim();
}

export function formatAadhaar(raw: string): string {
  const digits = sanitizeAadhaar(raw).replace(/\D/g, '').slice(0, 12);
  return digits.replace(/(\d{4})(?=\d)/g, '$1 ');
}

export function maskAadhaar(raw: string): string {
  const digits = sanitizeAadhaar(raw);
  if (digits.length < 4) return 'XXXX XXXX XXXX';
  return `XXXX XXXX ${digits.slice(-4)}`;
}

export function verifyVerhoeffChecksum(digits: string): boolean {
  if (!/^\d+$/.test(digits)) return false;
  let c = 0;
  for (let i = 0; i < digits.length; i += 1) {
    const digit = digits.charCodeAt(digits.length - 1 - i) - 48;
    c = VERHOEFF_D[c][VERHOEFF_P[i % 8][digit]];
  }
  return c === 0;
}

export function generateValidAadhaarFrom11Digits(prefix11: string): string {
  const clean = prefix11.replace(/\D/g, '').slice(0, 11);
  if (!/^[2-9]\d{10}$/.test(clean)) {
    throw new Error('Aadhaar 11-digit base must start with 2-9 and contain 11 digits.');
  }
  let c = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const digit = clean.charCodeAt(clean.length - 1 - i) - 48;
    c = VERHOEFF_D[c][VERHOEFF_P[(i + 1) % 8][digit]];
  }
  const checkDigit = VERHOEFF_INV[c];
  return `${clean}${checkDigit}`;
}

export function validateAadhaar(raw: string): AadhaarValidationResult {
  const normalized = sanitizeAadhaar(raw);
  const formatted = formatAadhaar(normalized);

  if (!normalized) {
    return {
      valid: false,
      normalized,
      formatted,
      error: 'Aadhaar number is required. Enter a 12-digit Aadhaar number.',
    };
  }

  if (!/^\d+$/.test(normalized)) {
    return {
      valid: false,
      normalized,
      formatted,
      error: 'Aadhaar must contain only digits (0-9). Remove any letters or symbols.',
    };
  }

  if (normalized.length !== 12) {
    return {
      valid: false,
      normalized,
      formatted,
      error: `Aadhaar must be exactly 12 digits (currently ${normalized.length}).`,
    };
  }

  if (/^[01]/.test(normalized)) {
    return {
      valid: false,
      normalized,
      formatted,
      error: 'Valid Aadhaar numbers never start with 0 or 1. Check the first digit.',
    };
  }

  if (!verifyVerhoeffChecksum(normalized)) {
    return {
      valid: false,
      normalized,
      formatted,
      error: 'Invalid Aadhaar checksum — double-check for a mistyped or swapped digit.',
    };
  }

  return {
    valid: true,
    normalized,
    formatted,
  };
}
