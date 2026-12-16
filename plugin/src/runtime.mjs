import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_WAIT_MS, MAX_WAIT_MS } from './config.mjs';
import { VERSION } from './version.mjs';
const entrypoint = fileURLToPath(new URL('../bin/bridge.mjs', import.meta.url));
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function readRuntime(stateDir) {
  const value = JSON.parse(await fs.readFile(path.join(stateDir, 'runtime.json'), 'utf8'));
  const url = new URL(value.url);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || !/^[a-f0-9]{64}$/.test(value.token)
      || !Number.isInteger(value.pid) || value.pid < 1) throw new Error('Invalid bridge discovery file');
  return value;
}
export async function readExistingRuntime(stateDir) {
  try { return await readRuntime(stateDir); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
export function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}
export async function api(runtime, name, args = {}, signal) {
  const defaultWait = name === 'codex_wait' && args?.compact ? DEFAULT_WAIT_MS : 0;
  const wait = Math.max(0, ...[args?.wait_ms, args?.timeout_ms ?? defaultWait]
    .filter(ms => Number.isInteger(ms) && ms <= MAX_WAIT_MS));
  const timeout = AbortSignal.timeout(Math.max(90000, wait + 60000));
  const response = await fetch(runtime.url + '/api/tool', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${runtime.token}` },
    body: JSON.stringify({ name, arguments: args }),
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `Bridge HTTP ${response.status}`);
  return result;
}
export async function health(runtime, timeoutMs = 1200) {
  try {
    const res = await fetch(runtime.url + '/health', { headers: { Authorization: `Bearer ${runtime.token}` }, signal: AbortSignal.timeout(timeoutMs) });
    return res.ok && (await res.json()).ok === true;
  } catch { return false; }
}
export async function ensureRuntime(config) {
  await fs.mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  try {
    const existing = await readRuntime(config.stateDir);
    if (await health(existing)) {
      if (await reuseOrReplace(existing, config)) return existing;
    }
  } catch (error) { if (error.message.startsWith('Bridge is already')) throw error; }
  const lockDir = path.join(config.stateDir, 'startup.lock');
  const deadline = Date.now() + 15000;
  let ownsLock = false;
  while (Date.now() < deadline) {
    try { await fs.mkdir(lockDir); ownsLock = true; break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try { const r = await readRuntime(config.stateDir); if (await health(r) && await reuseOrReplace(r, config, false)) return r; }
      catch (e) { if (e.message.startsWith('Bridge is already')) throw e; }
      await sleep(150);
    }
  }
  if (!ownsLock) throw new Error(`Bridge startup lock is busy: ${lockDir}. If a previous startup crashed, remove only this empty startup.lock directory.`);
  try {
    const existing = await readExistingRuntime(config.stateDir);
    if (existing && processAlive(existing.pid)) {
      // A busy daemon can miss the short fast-path probe. Allow a bounded
      // recovery window without starting a second writer for the same state.
      let reachable = false;
      for (const timeout of [1200, 3000, 6000]) {
        if (!processAlive(existing.pid)) break;
        if (await health(existing, timeout)) { reachable = true; break; }
        await sleep(200);
      }
      if (reachable) {
        if (await reuseOrReplace(existing, config, true)) return existing;
      } else if (processAlive(existing.pid)) {
        throw new Error(`Bridge is already running (PID ${existing.pid}) but the local health check failed. The current process was preserved. Retry when it responds.`);
      }
    }
    const args = [entrypoint, 'daemon', '--state-dir', config.stateDir, '--codex', config.command,
      '--request-timeout', String(config.requestTimeout)];
    if (config.allowAnyRoot) args.push('--allow-any-root');
    for (const root of config.roots) args.push('--allow-root', root);
    for (const arg of config.commandArgs) args.push('--codex-arg', arg);
    const logfile = await fs.open(path.join(config.stateDir, 'daemon.log'), 'a', 0o600);
    const child = spawn(process.execPath, args, { detached: true, windowsHide: true, stdio: ['ignore', logfile.fd, logfile.fd] });
    let spawnError;
    child.on('error', error => { spawnError = error; });
    child.unref();
    await logfile.close();
    const until = Date.now() + 12000;
    while (Date.now() < until) {
      if (spawnError) throw spawnError;
      try { const r = await readRuntime(config.stateDir); if (await health(r)) { await checkConfig(r, config); return r; } }
      catch (e) { if (e.message.startsWith('Bridge is already')) throw e; }
      await sleep(150);
    }
    child.kill();
    throw new Error(`Bridge daemon did not start. See ${path.join(config.stateDir, 'daemon.log')}`);
  } finally { await fs.rmdir(lockDir); }
}
async function readConfig(runtime) {
  const res = await fetch(runtime.url + '/config', { headers: { Authorization: `Bearer ${runtime.token}` }, signal: AbortSignal.timeout(2000) });
  if (!res.ok) throw new Error(`Cannot read bridge configuration: HTTP ${res.status}`);
  return res.json();
}
function configMatches(actual, config) {
  return actual.version === VERSION
    && Boolean(actual.allowAnyRoot) === Boolean(config.allowAnyRoot)
    && JSON.stringify(actual.roots) === JSON.stringify(config.roots)
    && actual.command === config.command
    && JSON.stringify(actual.commandArgs) === JSON.stringify(config.commandArgs);
}
async function reuseOrReplace(runtime, config, canShutdown = false) {
  const actual = await readConfig(runtime);
  if (configMatches(actual, config)) return true;
  if (!canShutdown) return false;
  if ((actual.activeCount ?? 0) > 0) {
    throw new Error(`Bridge is already running with ${actual.activeCount} active task(s) and different configuration or version. Finish or cancel them before switching.`);
  }
  const response = await fetch(runtime.url + '/shutdown', {
    method: 'POST', headers: { Authorization: `Bearer ${runtime.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ idle_only: true }), signal: AbortSignal.timeout(2000),
  });
  if (!response.ok) throw new Error(`Bridge is already running and refused to shut down: HTTP ${response.status}`);
  const until = Date.now() + 3000;
  while (Date.now() < until && processAlive(runtime.pid)) await sleep(100);
  if (processAlive(runtime.pid)) throw new Error('Bridge is already shutting down. Refresh after the previous daemon exits.');
  return false;
}
async function checkConfig(runtime, config) {
  const actual = await readConfig(runtime);
  if (actual.version !== VERSION) {
    throw new Error('Bridge is already running a different version. Stop the old daemon with the configured --state-dir, then refresh the MCP connection to load the updated tools.');
  }
  if (Boolean(actual.allowAnyRoot) !== Boolean(config.allowAnyRoot) || JSON.stringify(actual.roots) !== JSON.stringify(config.roots) || actual.command !== config.command || JSON.stringify(actual.commandArgs) !== JSON.stringify(config.commandArgs)) {
    throw new Error('Bridge is already running with different allowed roots or Codex command. Stop it before changing configuration, or use a separate --state-dir.');
  }
}
