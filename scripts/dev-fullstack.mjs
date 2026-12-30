import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const sandboxPort = process.env.SANDBOX_DAEMON_PORT || '8788';
const workerPort = process.env.WORKER_PORT || '8787';

function runStep(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: rootDir,
      stdio: 'inherit',
      env: process.env,
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(' ')} exited with code ${code}`));
    });
  });
}

console.log('[dev:all] Building frontend & React vendor runtime...');
await runStep('pnpm', ['run', 'build']);

console.log(`[dev:all] Starting local Sandbox Daemon on http://127.0.0.1:${sandboxPort} ...`);
const sandboxChild = spawn(process.execPath, ['sandbox/daemon.mjs'], {
  cwd: rootDir,
  stdio: 'inherit',
  env: {
    ...process.env,
    SANDBOX_DAEMON_PORT: sandboxPort,
  },
});

// Wait briefly for daemon health before booting wrangler dev
const deadline = Date.now() + 8_000;
let daemonReady = false;
while (Date.now() < deadline) {
  try {
    const r = await fetch(`http://127.0.0.1:${sandboxPort}/health`);
    if (r.ok) {
      daemonReady = true;
      break;
    }
  } catch {}
  await new Promise((r) => setTimeout(r, 150));
}

if (!daemonReady) {
  console.error('[dev:all] Sandbox Daemon failed to become healthy within 8s');
  sandboxChild.kill('SIGTERM');
  process.exit(1);
}

console.log(`[dev:all] Starting Cloudflare Worker (wrangler dev) on http://127.0.0.1:${workerPort} ...`);
const workerChild = spawn('pnpm', ['exec', 'wrangler', 'dev', '--port', workerPort], {
  cwd: rootDir,
  stdio: 'inherit',
  env: process.env,
});

let exiting = false;
const shutdown = (code = 0) => {
  if (exiting) return;
  exiting = true;
  sandboxChild.kill('SIGTERM');
  workerChild.kill('SIGTERM');
  setTimeout(() => process.exit(code), 300).unref();
};

sandboxChild.on('exit', (code) => {
  if (!exiting) {
    console.error(`[dev:all] Sandbox Daemon exited unexpectedly (code=${code})`);
    shutdown(code || 1);
  }
});

workerChild.on('exit', (code) => {
  if (!exiting) {
    console.log(`[dev:all] Wrangler dev exited (code=${code})`);
    shutdown(code || 0);
  }
});

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
