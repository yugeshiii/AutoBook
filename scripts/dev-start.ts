import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const rootDir = process.cwd();
const envFile = path.join(rootDir, '.env');
if (fs.existsSync(envFile) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envFile);
}
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const includeMock = process.argv.includes('--mock') || process.env.START_MOCK !== '0';

interface ManagedProc {
  name: string;
  child: ChildProcess;
}

const children: ManagedProc[] = [];

function startService(name: string, args: string[]): void {
  const child = spawn(npmCmd, args, {
    cwd: rootDir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: process.env,
  });
  children.push({ name, child });
  child.on('exit', (code) => {
    console.log(`[Launcher] ${name} exited (code=${code})`);
  });
}

console.log('====================================================');
console.log(' AutoBook Local Stack Launcher');
console.log(' - Coordinator API: http://127.0.0.1:4000');
console.log(' - Dashboard UI:    http://127.0.0.1:5173');
if (includeMock) {
  console.log(' - Mock Site:       http://127.0.0.1:4100 (Admin: /admin)');
}
console.log('====================================================');

startService('coordinator', ['run', 'dev:coordinator']);
if (includeMock) {
  startService('mock-site', ['run', 'dev:mock']);
}
setTimeout(() => {
  startService('worker', ['run', 'dev:worker']);
  startService('ui', ['run', 'dev:ui']);
}, 1500);

const shutdown = () => {
  console.log('\n[Launcher] Shutting down all services...');
  for (const { child } of children) {
    child.kill();
  }
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
path.resolve(rootDir);
