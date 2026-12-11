#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { processAlive, readExistingRuntime, sleep } from '../plugin/src/runtime.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceDir = path.join(rootDir, 'plugin');
const defaultTarget = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-codex-bridge');

function parseArgs(argv) {
  const opts = { target: defaultTarget, uninstall: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--target') opts.target = path.resolve(argv[++i]);
    else if (arg === '--uninstall') opts.uninstall = true;
    else if (arg === '-h' || arg === '--help') {
      console.log('Usage: node scripts/install.mjs [--target PATH] [--uninstall]');
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

async function stopDaemonIfRunning(stateDir) {
  const rt = await readExistingRuntime(stateDir);
  if (!rt || !processAlive(rt.pid)) return false;
  const headers = { Authorization: `Bearer ${rt.token}`, 'Content-Type': 'application/json' };
  const config = await fetch(rt.url + '/config', { headers, signal: AbortSignal.timeout(2000) });
  if (!config.ok) throw new Error(`Cannot check whether the bridge is idle: HTTP ${config.status}`);
  if ((await config.json()).activeCount > 0) throw new Error('Bridge has active tasks. Run the installer after they finish.');
  const res = await fetch(rt.url + '/shutdown', {
    method: 'POST', headers, body: JSON.stringify({ idle_only: true }), signal: AbortSignal.timeout(2000),
  });
  if (!res.ok) throw new Error(`Bridge refused to shut down: HTTP ${res.status}`);
  const until = Date.now() + 5000;
  while (Date.now() < until && processAlive(rt.pid)) await sleep(100);
  if (processAlive(rt.pid)) throw new Error('Bridge is still shutting down. Retry once it exits.');
  return true;
}

async function syncDirectory(src, dst) {
  await fs.mkdir(dst, { recursive: true });
  const srcEntries = await fs.readdir(src, { withFileTypes: true });
  const srcNames = new Set(srcEntries.map(e => e.name));
  const dstEntries = await fs.readdir(dst, { withFileTypes: true });
  for (const entry of dstEntries) {
    if (!srcNames.has(entry.name)) {
      await fs.rm(path.join(dst, entry.name), { recursive: true, force: true });
    }
  }
  for (const entry of srcEntries) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      await syncDirectory(srcPath, dstPath);
    } else {
      await fs.copyFile(srcPath, dstPath);
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const legacyWorkspaceState = path.join(rootDir, '.agy-codex', 'state');
  const globalDataState = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-codex-bridge', 'state');

  if (opts.uninstall) {
    await stopDaemonIfRunning(globalDataState);
    await fs.rm(opts.target, { recursive: true, force: true });
    console.log(`Uninstalled global plugin: ${opts.target}`);
    return;
  }

  // Stop stale legacy workspace daemon if still alive.
  if (await stopDaemonIfRunning(legacyWorkspaceState)) {
    console.log(`Stopped legacy workspace daemon (${legacyWorkspaceState})`);
  }
  // Stop idle global daemon if present so new version starts cleanly.
  if (await stopDaemonIfRunning(globalDataState)) {
    console.log(`Stopped previous global daemon (${globalDataState})`);
  }

  await syncDirectory(sourceDir, opts.target);

  console.log(`Installed agy-codex-bridge globally to:\n  ${opts.target}`);
}

main().catch(err => {
  console.error(err.message || err);
  process.exitCode = 1;
});
