import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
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

// Spawn actual programs without shell interpolation. npm's Windows .cmd shim is
// replaced with node + its known JS entrypoint, not passed through cmd.exe.
export function resolveCommand(command, args = [], env = process.env) {
  if (/\.cmd$/i.test(command) || (process.platform === 'win32' && !path.extname(command))) {
    const dirs = path.dirname(command) !== '.' ? [path.dirname(command)] : (env.PATH || '').split(path.delimiter);
    for (const dir of dirs) {
      const entry = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      if (['codex', 'codex.cmd'].includes(path.basename(command).toLowerCase()) && fs.existsSync(entry)) {
        try {
          const require = createRequire(entry);
          const platform = process.arch === 'arm64' ? 'arm64' : 'x64';
          const pkg = require.resolve(`@openai/codex-win32-${platform}/package.json`);
          const triple = platform === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
          const binary = path.join(path.dirname(pkg), 'vendor', triple, 'bin', 'codex.exe');
          if (fs.existsSync(binary)) return { command: binary, args };
        } catch { /* Older npm layouts use the JS launcher. */ }
        const packageJson = path.resolve(path.dirname(entry), '..', 'package.json');
        return { command: process.execPath, args: [entry, ...args], runtimeFiles: [entry, packageJson] };
      }
    }
    if (/\.cmd$/i.test(command)) throw new Error('Use a Codex executable or node + codex.js; arbitrary .cmd shims are not supported');
  }
  return { command, args };
}
