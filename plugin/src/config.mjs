import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';

export const DEFAULT_WAIT_MS = 300000;
export const MAX_WAIT_MS = 540000;

function legacyStateDir() {
  return path.join(os.homedir(), '.antigravity-codex');
}

function waitOptions(argv, env) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'state-dir': { type: 'string' },
      'timeout-sec': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return { mode: 'help' };
  const [conversationId] = positionals;
  if (positionals.length !== 1 || !conversationId.trim()) throw new Error('wait requires one conversation ID');
  if (values['state-dir'] === '') throw new Error('--state-dir requires a path');
  const stateDir = values['state-dir'] ?? (env.CODEX_BRIDGE_STATE_DIR || undefined);
  const timeoutSec = values['timeout-sec'];
  const timeoutMs = timeoutSec === undefined ? undefined : Number(timeoutSec) * 1000;
  if (timeoutSec !== undefined && (!/^\d+$/.test(timeoutSec) || timeoutMs <= 0 || timeoutMs > 2 ** 31 - 1)) {
    throw new Error('--timeout-sec must be a positive integer up to 2147483');
  }
  return {
    mode: 'wait', conversationId, timeoutMs,
    stateDir: stateDir ? path.resolve(stateDir) : path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-codex-bridge', 'state'),
    fallbackStateDir: stateDir ? undefined : legacyStateDir(),
  };
}

function canonicalPath(target) {
  const real = (fs.realpathSync.native || fs.realpathSync)(path.resolve(target));
  return process.platform === 'win32' && /^[a-z]:[\\/]/.test(real) ? real[0].toUpperCase() + real.slice(1) : real;
}

export function options(argv = process.argv.slice(2), env = process.env) {
  if (argv[0] === 'wait') return waitOptions(argv.slice(1), env);
  const config = {
    mode: 'mcp',
    stateDir: env.CODEX_BRIDGE_STATE_DIR || legacyStateDir(),
    command: env.CODEX_BRIDGE_CODEX || 'codex',
    commandArgs: JSON.parse(env.CODEX_BRIDGE_CODEX_ARGS || '[]'),
    roots: env.CODEX_BRIDGE_ROOTS ? JSON.parse(env.CODEX_BRIDGE_ROOTS) : [],
    allowAnyRoot: env.CODEX_BRIDGE_ALLOW_ANY_ROOT === '1' || env.CODEX_BRIDGE_ALLOW_ANY_ROOT === 'true',
    requestTimeout: 30000,
  };
  const flags = { '--state-dir': 'stateDir', '--codex': 'command', '--request-timeout': 'requestTimeout' };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (['mcp', 'daemon', 'doctor', 'stop'].includes(flag)) config.mode = flag;
    else if (flag === '--allow-root') config.roots.push(argv[++i]);
    else if (flag === '--allow-any-root') config.allowAnyRoot = true;
    else if (flag === '--codex-arg') config.commandArgs.push(argv[++i]);
    else if (flags[flag]) config[flags[flag]] = argv[++i];
    else if (flag === '--help' || flag === '-h') config.mode = 'help';
    else throw new Error(`Unknown argument: ${flag}`);
  }
  if (!config.allowAnyRoot && !config.roots.length) config.roots.push(process.cwd());
  if (!Array.isArray(config.commandArgs) || !config.commandArgs.every(x => typeof x === 'string')) throw new Error('CODEX_BRIDGE_CODEX_ARGS must be a JSON string array');
  if (!Array.isArray(config.roots) || !config.roots.every(x => typeof x === 'string' && x)) throw new Error('Allowed roots must be a JSON string array');
  config.roots = [...new Set(config.roots.map(p => canonicalPath(p)))];
  config.stateDir = path.resolve(config.stateDir);
  config.requestTimeout = Number(config.requestTimeout);
  if (!Number.isInteger(config.requestTimeout) || config.requestTimeout < 100) throw new Error('Invalid request timeout');
  return config;
}

export function allowedDirectory(cwd, roots, allowAnyRoot = false) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new Error('cwd must be an absolute project directory');
  const resolved = canonicalPath(cwd);
  if (!fs.statSync(resolved).isDirectory()) throw new Error('cwd must be a directory');
  if (allowAnyRoot) {
    if (resolved === path.parse(resolved).root) throw new Error(`Refusing filesystem root as project directory: ${resolved}`);
    return resolved;
  }
  if (!roots.some(root => {
    const rel = path.relative(root, resolved);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  })) throw new Error(`Project is outside the configured allowed roots: ${resolved}`);
  return resolved;
}

function npmLaunch(dir) {
  const entry = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  if (!fs.existsSync(entry)) return null;
  try {
    const require = createRequire(entry);
    const platform = process.arch === 'arm64' ? 'arm64' : 'x64';
    const pkg = require.resolve(`@openai/codex-win32-${platform}/package.json`);
    const triple = platform === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
    const binary = path.join(path.dirname(pkg), 'vendor', triple, 'bin', 'codex.exe');
    if (fs.existsSync(binary)) return { command: binary, args: [] };
  } catch { /* Older npm layouts use the JS launcher. */ }
  return { command: process.execPath, args: [entry], runtimeFiles: [entry, path.resolve(path.dirname(entry), '..', 'package.json')] };
}

const versions = new Map();
let desktopPackage;

function installedVersion(launch, env, refresh) {
  const files = [launch.command, ...(launch.runtimeFiles ?? [])];
  const key = files.join('\0');
  const signature = files.map(file => {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return stat && [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
  }).join('|');
  const cached = versions.get(key);
  if (cached?.signature === signature && (cached.version || (!refresh && Date.now() - cached.checkedAt < 30000))) return cached.version;
  const result = spawnSync(launch.command, [...launch.args, '--version'], {
    env, encoding: 'utf8', windowsHide: true, timeout: 2500,
  });
  const match = result.status === 0 && result.stdout.match(/^codex(?:-cli)?\s+(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?/m);
  const version = match ? [Number(match[1]), Number(match[2]), Number(match[3]), match[4]] : null;
  versions.set(key, { signature, version, checkedAt: Date.now() });
  return version;
}

function compareVersions(a, b) {
  if (!a || !b) return Number(Boolean(a)) - Number(Boolean(b));
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  if (!a[3] || !b[3]) return Number(!a[3]) - Number(!b[3]);
  return a[3].localeCompare(b[3], 'en', { numeric: true });
}

// PowerShell's Appx module can take longer to load than the probe timeout.
// Use only the registered package name, never an executable path from HKCU.
function registeredDesktopDirs(system32, env) {
  const programFiles = env.ProgramW6432 || env.ProgramFiles;
  if (!programFiles || !path.isAbsolute(programFiles)) return [];
  const packages = 'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
  const result = spawnSync(path.join(system32, 'reg.exe'),
    ['query', packages, '/f', 'OpenAI.Codex_*__2p2nqsd0c76g0', '/k'],
    { env, encoding: 'utf8', windowsHide: true, timeout: 1000 });
  if (result.status !== 0) return [];
  return result.stdout.split(/\r?\n/u).map(line => path.basename(line.trim()))
    .filter(name => /^OpenAI\.Codex_\d+(?:\.\d+){3}_(?:x64|arm64|x86|neutral)__2p2nqsd0c76g0$/i.test(name))
    .map(name => path.join(programFiles, 'WindowsApps', name, 'app', 'resources'))
    .filter(dir => fs.existsSync(path.join(dir, 'codex.exe')));
}

function desktopCodexDirs(env, refresh) {
  const root = env.SystemRoot || env.WINDIR;
  if (!root) return [];
  if (!refresh && desktopPackage && Date.now() - desktopPackage.checkedAt < 60000) return desktopPackage.dirs;
  const system32 = path.join(root, 'System32');
  let dirs = registeredDesktopDirs(system32, env);
  if (!dirs.length) {
    // Also support installations on a different drive.
    const powershell = path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      'Get-AppxPackage -Name OpenAI.Codex | ForEach-Object { $_.InstallLocation }'], {
      env, encoding: 'utf8', windowsHide: true, timeout: 2500,
    });
    dirs = result.status === 0 ? result.stdout.split(/\r?\n/u).map(line => line.trim())
      .filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, 'app', 'resources'))
      : (desktopPackage?.dirs ?? []).filter(dir => fs.existsSync(path.join(dir, 'codex.exe')));
  }
  desktopPackage = { checkedAt: Date.now(), dirs };
  return dirs;
}

function defaultWindowsLaunch(env, refresh) {
  const dirs = (env.PATH || '').split(path.delimiter);
  if (env.APPDATA) dirs.push(path.join(env.APPDATA, 'npm'));
  if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin'));
  if (env.CODEX_APP_RUNTIME_CLI_PATH) dirs.push(path.dirname(env.CODEX_APP_RUNTIME_CLI_PATH));
  dirs.push(...desktopCodexDirs(env, refresh));
  let best = null, bestVersion = null, fallback = null;
  for (const dir of new Set(dirs.filter(dir => path.isAbsolute(dir)))) {
    const native = path.join(dir, 'codex.exe');
    const launches = [npmLaunch(dir), fs.existsSync(native) ? { command: native, args: [] } : null];
    for (const launch of launches.filter(Boolean)) {
      fallback ??= launch;
      const version = installedVersion(launch, env, refresh);
      if (version && compareVersions(version, bestVersion) > 0) {
        best = launch;
        bestVersion = version;
      }
    }
  }
  return best ?? fallback;
}

// Resolve Windows npm shims without running a command shell.
export function resolveCommand(command, args = [], env = process.env, refresh = false) {
  if (process.platform === 'win32' && command.toLowerCase() === 'codex') {
    const launch = defaultWindowsLaunch(env, refresh);
    if (launch) return { ...launch, args: [...launch.args, ...args] };
  }
  if (/\.cmd$/i.test(command)) {
    if (path.basename(command).toLowerCase() === 'codex.cmd') {
      const dirs = path.dirname(command) !== '.' ? [path.resolve(path.dirname(command))] : (env.PATH || '').split(path.delimiter);
      for (const dir of dirs.filter(dir => path.isAbsolute(dir))) {
        const launch = npmLaunch(dir);
        if (launch) return { ...launch, args: [...launch.args, ...args] };
      }
    }
    throw new Error('Use a Codex executable or node + codex.js; arbitrary .cmd shims are not supported');
  }
  return { command, args };
}
