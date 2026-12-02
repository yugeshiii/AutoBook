import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { generateValidAadhaarFrom11Digits } from '@autobook/shared';
import { createCoordinatorApp } from './server.js';
import { importCustomersFile, importLoginsFile } from './import/importer.js';

const TEST_KEY = crypto.randomBytes(32).toString('hex');
const aadhaarFor = (n: number) =>
  generateValidAadhaarFrom11Digits(`2345678${String(n).padStart(4, '0')}`);

test('SQLite trigger hard-enforces max 4 customers per login and supports AES encryption + Aadhaar validation + PII purge', async () => {
  const { app, repo, close } = await createCoordinatorApp({
    dbPath: ':memory:',
    encryptionKeyHex: TEST_KEY,
  });

  try {
    const run = repo.createRun({
      name: 'Morning Quota',
      adapterName: 'mock',
      targetUrl: 'http://127.0.0.1:4100',
    });

    const login = repo.createLogin(run.id, {
      label: 'Batch-01',
      username: 'acct1',
      password: 'SecretPassword123!',
      upiId: 'acct1@okhdfcbank',
      priority: 1,
    });

    // Invalid Aadhaar checksum must be rejected
    assert.throws(() => {
      repo.createCustomer(run.id, {
        loginId: login.id,
        fullName: 'Bad Aadhaar',
        age: 26,
        gender: 'M',
        idType: 'AADHAAR',
        idNumber: '234567890123', // fails Verhoeff
      });
    }, /INVALID_AADHAAR/);

    for (let i = 1; i <= 4; i += 1) {
      repo.createCustomer(run.id, {
        loginId: login.id,
        fullName: `Customer ${i}`,
        age: 25 + i,
        gender: i === 4 ? 'T' : i % 2 === 0 ? 'F' : 'M',
        idType: 'AADHAAR',
        idNumber: aadhaarFor(i),
        phone: `987654321${i}`,
      });
    }

    // 5th customer assigned to same login MUST fail at SQLite trigger level
    assert.throws(() => {
      repo.createCustomer(run.id, {
        loginId: login.id,
        fullName: 'Customer 5',
        age: 30,
        gender: 'F',
        idType: 'AADHAAR',
        idNumber: aadhaarFor(5),
      });
    }, /MAX_4_CUSTOMERS_PER_LOGIN/);

    // Verify decryption round-trip for worker dispatch
    const batches = repo.buildDecryptedBatches(run.id);
    assert.equal(batches.length, 1);
    assert.equal(batches[0].password, 'SecretPassword123!');
    assert.equal(batches[0].customers.length, 4);
    assert.equal(batches[0].customers[0].idNumber, aadhaarFor(1));
    assert.equal(batches[0].customers[3].gender, 'T');

    // Verify API pre-flight validation passes
    const valRes = await app.inject({
      method: 'POST',
      url: `/api/runs/${run.id}/validate`,
    });
    assert.equal(valRes.statusCode, 200);
    const valBody = valRes.json();
    assert.equal(valBody.validation.valid, true);

    // Verify PII purge clears ciphertext while keeping run/session telemetry intact
    const purged = repo.purgeRunPii(run.id);
    assert.equal(purged.purgedLogins, 1);
    assert.equal(purged.purgedCustomers, 4);
    const afterLogins = repo.listLogins(run.id);
    assert.equal(afterLogins[0].hasPassword, false);
  } finally {
    await close();
  }
});

test('CSV import, auto-fill assignment, and backup login swap work end-to-end', async () => {
  const { repo, close } = await createCoordinatorApp({
    dbPath: ':memory:',
    encryptionKeyHex: TEST_KEY,
  });

  try {
    const run = repo.createRun({
      name: 'Import Test',
      adapterName: 'mock',
      targetUrl: 'http://127.0.0.1:4100',
    });

    const loginCsv = [
      'label,username,password,upi_id,priority,is_backup',
      'Batch-01,u1,p1,u1@ybl,1,false',
      'Batch-02,u2,p2,u2@ybl,2,false',
      'Backup-01,b1,bp1,b1@okaxis,99,true',
    ].join('\n');

    const loginSummary = await importLoginsFile(repo, run.id, Buffer.from(loginCsv), 'logins.csv');
    assert.equal(loginSummary.importedCount, 3);
    assert.equal(loginSummary.errors.length, 0);

    const custCsv = [
      'login_label,full_name,age,gender,id_type,id_number,phone',
      `Batch-01,Alice,30,F,AADHAAR,${aadhaarFor(11)},9876543210`,
      `,Bob,31,M,AADHAAR,${aadhaarFor(12)},9876543211`,
      `,Charlie,32,M,AADHAAR,${aadhaarFor(13)},9876543212`,
      `,Diana,33,T,AADHAAR,${aadhaarFor(14)},9876543213`,
      `,Evan,34,M,AADHAAR,${aadhaarFor(15)},9876543214`,
    ].join('\n');

    const custSummary = await importCustomersFile(repo, run.id, Buffer.from(custCsv), 'customers.csv');
    assert.equal(custSummary.importedCount, 5);

    const autoRes = repo.autoFillUnassigned(run.id);
    assert.equal(autoRes.assignedCount, 4);
    assert.equal(autoRes.remainingUnassigned, 0);

    const batches = repo.buildDecryptedBatches(run.id);
    assert.equal(batches.length, 2);
    assert.equal(batches[0].customers.length, 4);
    assert.equal(batches[1].customers.length, 1);

    // Swap Batch-01 onto Backup-01
    const swapped = repo.swapSessionToBackupLogin(run.id, batches[0].sessionRunId);
    assert.equal(swapped.username, 'b1');
    assert.equal(swapped.customers.length, 4);

    // Run logs persistence + pinpoint metadata + filtering + clear
    repo.appendLogs([
      {
        runId: run.id,
        sessionRunId: batches[0].sessionRunId,
        loginLabel: 'Batch-01',
        workerId: 'pc-primary',
        shardId: 0,
        level: 'info',
        stage: 'LOGIN',
        code: 'LOGIN_START',
        source: 'ShardProcess.stageSingleSession',
        url: 'https://example.local/#/login',
        selector: null,
        stack: null,
        message: 'Opening login page',
        timestamp: Date.now(),
      },
      {
        runId: run.id,
        sessionRunId: batches[0].sessionRunId,
        loginLabel: 'Batch-01',
        workerId: 'pc-primary',
        shardId: 0,
        level: 'error',
        stage: 'LOGIN',
        code: 'LOGIN_SELECTOR_NOT_FOUND',
        source: 'LiveSiteAdapter.login',
        url: 'https://example.local/#/login',
        selector: '#txtInput',
        stack: 'AutoBookError: selector missing\n    at LiveSiteAdapter.login',
        message: 'Could not find captcha input (#txtInput)',
        timestamp: Date.now() + 1,
      },
    ]);
    assert.equal(repo.listRunLogs(run.id).length, 2);
    const errLogs = repo.listRunLogs(run.id, { level: 'error' });
    assert.equal(errLogs.length, 1);
    assert.equal(errLogs[0].source, 'LiveSiteAdapter.login');
    assert.equal(errLogs[0].selector, '#txtInput');
    assert.equal(errLogs[0].url, 'https://example.local/#/login');
    assert.ok(errLogs[0].stack?.includes('LiveSiteAdapter.login'));
    assert.equal(repo.clearRunLogs(run.id), 2);
    assert.equal(repo.listRunLogs(run.id).length, 0);
  } finally {
    await close();
  }
});

test('POST /api/test-login returns pinpoint AutoBookError when offline, decrypts stored credentials, and broadcasts ephemeral local logs safely', async () => {
  const { app, repo, hub, close } = await createCoordinatorApp({
    dbPath: ':memory:',
    encryptionKeyHex: TEST_KEY,
  });

  try {
    const run = repo.createRun({
      name: 'Live Login Test',
      adapterName: 'live',
      targetUrl: 'https://example.local/#/userLogin',
    });

    const login = repo.createLogin(run.id, {
      label: 'Primary-01',
      username: 'real_acct_01',
      password: 'RealPassword#99',
      upiId: 'acct01@okhdfcbank',
      priority: 1,
    });

    // Decrypted login lookup works cleanly
    const creds = repo.getDecryptedLoginCredentials(login.id);
    assert.equal(creds.username, 'real_acct_01');
    assert.equal(creds.password, 'RealPassword#99');
    assert.equal(creds.label, 'Primary-01');

    // Missing login throws pinpoint AutoBookError
    assert.throws(() => repo.getDecryptedLoginCredentials('non-existent'), /LOGIN_NOT_FOUND|was not found/);

    // POST /api/test-login returns structured 503 AutoBookError when no worker is connected
    const res = await app.inject({
      method: 'POST',
      url: '/api/test-login',
      payload: {
        runId: run.id,
        loginId: login.id,
      },
    });
    assert.equal(res.statusCode, 503);
    const body = res.json();
    assert.equal(body.code, 'NO_ONLINE_WORKER');
    assert.equal(body.source, 'RunOrchestrator.testLogin');
    assert.equal(body.stage, 'LOGIN');

    // Ephemeral logs from a Local Browser Storage runId (not present in SQLite) do NOT fail FK checks
    const localLogs = hub.recordAndBroadcastLogs([
      {
        runId: 'local-browser-only-run-id',
        sessionRunId: 'test:abc',
        loginLabel: 'Primary-01',
        workerId: 'pc-primary',
        shardId: 0,
        level: 'info',
        stage: 'LOGIN',
        code: 'TEST_LOGIN_OK',
        source: 'ShardProcess.runTestLogin',
        url: 'https://example.local/#/welcome',
        selector: null,
        stack: null,
        message: 'Login verified',
        timestamp: Date.now(),
      },
    ]);
    assert.equal(localLogs.length, 1);
    assert.equal(localLogs[0].code, 'TEST_LOGIN_OK');
    assert.equal(localLogs[0].runId, 'local-browser-only-run-id');
  } finally {
    await close();
  }
});
