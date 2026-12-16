import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import { Worker, SHARE_ENV } from 'node:worker_threads';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveCommand } from './config.mjs';
import { VERSION } from './version.mjs';

function identifyLaunch(launch) {
  const filename = process.platform === 'win32' && !path.extname(launch.command)
    ? launch.command + '.exe' : launch.command;
  const candidates = path.basename(launch.command) !== launch.command
    ? [path.resolve(launch.command)]
    : (process.env.PATH || '').split(path.delimiter).map(dir => path.resolve(dir, filename));
  const binary = candidates.find(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
  const executable = binary ? fs.realpathSync.native(binary) : launch.command;
  const hostName = process.platform === 'win32' ? 'codex-code-mode-host.exe' : 'codex-code-mode-host';
  const files = binary
    ? [executable, path.join(path.dirname(executable), hostName), ...(launch.runtimeFiles ?? [])]
    : [];
  // A desktop sign-in or workspace switch can replace the CLI's credentials
  // while the bridge stays alive. Track only file metadata, never token contents.
  files.push(path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json'));
  const identity = JSON.stringify([launch.command, ...files.map(file => {
    const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    return [file, stat && [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String)];
  })]);
  return { ...launch, identity };
}

export class CodexClient extends EventEmitter {
  constructor(config) {
    super();
    this.config = config;
    this.pending = new Map();
    this.sequence = 0;
    this.stderr = '';
    this.readyPromise = null;
    this.launchIdentity = null;
    this.closed = false;
    this.disposed = false;
    this.generation = 0;
  }
  resolveLaunch(refresh = false) {
    const command = this.config.command;
    const args = [...this.config.commandArgs, 'app-server'];
    if (process.platform !== 'win32' || command.toLowerCase() !== 'codex') {
      return identifyLaunch(resolveCommand(command, args));
    }
    if (this.probe) return this.probe;
    if (!this.worker) {
      const worker = new Worker(new URL('./launch-worker.mjs', import.meta.url), {
        workerData: { command, args }, env: SHARE_ENV, execArgv: [],
      });
      this.worker = worker;
      worker.on('error', error => this.emit('diagnostic', error.message));
      worker.once('exit', () => { if (this.worker === worker) this.worker = null; });
    }
    const worker = this.worker;
    worker.ref();
    this.probe = new Promise((resolve, reject) => {
      const onExit = () => reject(new Error('Codex version check stopped before completion.'));
      worker.once('exit', onExit);
      worker.once('message', ({ launch, error }) => {
        worker.off('exit', onExit);
        if (error) reject(error);
        else resolve(launch);
      });
      worker.postMessage(refresh);
    }).then(identifyLaunch).finally(() => {
      this.probe = null;
      worker.unref();
    });
    return this.probe;
  }
  async start() {
    if (this.disposed) throw new Error('Codex client has been shut down');
    if (!this.readyPromise) {
      this.closed = false;
      const generation = ++this.generation;
      this.readyPromise = this.connect(generation).catch(error => {
        if (generation === this.generation) this.disconnect(error);
        throw error;
      });
    }
    return this.readyPromise;
  }
  async connect(generation) {
    const launch = this.nextLaunch ?? await this.resolveLaunch();
    this.nextLaunch = null;
    if (this.disposed || generation !== this.generation) throw new Error('Codex client closed');
    this.launchIdentity = launch.identity;
    this.needsReconnect = false;
    this.child = spawn(launch.command, launch.args, {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      env: { ...process.env, CODEX_BRIDGE_CHILD: '1' },
    });
    this.child.stdin.on('error', () => {});
    this.child.stderr.setEncoding('utf8');
    this.stderr = '';
    this.child.stderr.on('data', text => {
      if (generation === this.generation) this.stderr = (this.stderr + text).slice(-6000);
    });
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.lines.on('line', line => {
      if (generation !== this.generation) return;
      try { this.receive(JSON.parse(line)); }
      catch (error) { this.emit('diagnostic', `Invalid app-server message: ${error.message}`); }
    });
    const fail = error => { if (generation === this.generation && !this.disposed) this.disconnect(error); };
    this.child.once('error', error => fail(new Error(`Could not start Codex: ${error.message}`)));
    this.child.once('exit', (code, signal) => fail(new Error(`Codex exited (${code ?? signal}). Check the daemon log and codex login status.`)));
    const result = await this.request('initialize', {
      clientInfo: { name: 'antigravity_codex_bridge', title: 'Antigravity Codex Bridge', version: VERSION },
      capabilities: {},
    });
    this.write({ method: 'initialized', params: {} });
    return result;
  }
  async refreshRuntime(isIdle, refresh = false) {
    // An old App Server can lazily start the replacement host after an npm update.
    if (this.launchIdentity === null) return true;
    const generation = this.generation;
    const launch = await this.resolveLaunch(refresh);
    if (generation !== this.generation || (!this.needsReconnect && this.launchIdentity === launch.identity)) return true;
    // Operations may have started while discovery was running.
    if (!isIdle() || this.pending.size) return false;
    this.disconnect(new Error('Codex installation or sign-in changed; restarting App Server.'));
    this.nextLaunch = launch;
    return true;
  }
  async checkAccess(refreshToken = false) {
    try {
      const { account, requiresOpenaiAuth } = await this.request('account/read', { refreshToken });
      if (!account && requiresOpenaiAuth) return 'signed_out';
      if (account?.type !== 'chatgpt') return 'local';
      await this.request('account/rateLimits/read');
      return 'verified';
    } catch (error) {
      if (error.code === 401 || /\b401\b|unauthorized|refresh token (?:has|was|is)/i.test(error.message)) {
        this.needsReconnect = true;
        return 'unauthorized';
      }
      // Older servers and custom providers may lack the usage endpoint.
      return 'unverified';
    }
  }
  write(message) {
    if (this.closed || !this.child?.stdin.writable) throw new Error('Codex app-server is not connected');
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }
  request(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const error = new Error(`Codex ${method} timed out; completion is unknown. Query the conversation before retrying.`);
        error.uncertain = true;
        reject(error);
      }, this.config.requestTimeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  respond(id, result, error) {
    this.write(error ? { id, error } : { id, result });
  }
  receive(message) {
    if (message.method === 'turn/completed' && /\b401\b|unauthorized/i.test(message.params?.turn?.error?.message ?? '')) {
      this.needsReconnect = true;
    }
    if (message.method && message.id !== undefined) this.emit('request', message);
    else if (message.method) this.emit('notification', message);
    else {
      const item = this.pending.get(message.id);
      if (!item) return;
      this.pending.delete(message.id);
      clearTimeout(item.timer);
      if (message.error) item.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
      else item.resolve(message.result);
    }
  }
  disconnect(error, notify = true) {
    if (this.closed) return;
    this.closed = true;
    this.readyPromise = null;
    this.launchIdentity = null;
    this.generation++;
    // A lost response may have followed an applied mutation. Reconnect the
    // transport, but never replay any request automatically.
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(Object.assign(new Error(error.message), { uncertain: true }));
    }
    this.pending.clear();
    if (this.child && !this.child.killed) {
      this.child.stdin.end();
      // The npm wrapper forwards signals; direct executables are supported too.
      this.child.kill();
    }
    this.lines?.close();
    if (notify) this.emit('disconnect', error.message);
  }
  close() {
    this.disposed = true;
    this.worker?.terminate();
    this.disconnect(new Error('Codex client closed'), false);
  }
}
