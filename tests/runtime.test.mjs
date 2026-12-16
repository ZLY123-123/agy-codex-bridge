import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CodexClient } from '../plugin/src/codex.mjs';
import { options, resolveCommand } from '../plugin/src/config.mjs';
import { Manager } from '../plugin/src/manager.mjs';
import { startDaemon } from '../plugin/src/daemon.mjs';
import { api, ensureRuntime, health } from '../plugin/src/runtime.mjs';

test('Windows discovers a Store upgrade during the cache window and survives an Appx timeout',
  { skip: process.platform !== 'win32' }, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'agy-store-'));
    const pkg = 'OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0';
    const env = { SystemRoot: root, ProgramFiles: root, PATH: root };
    const old = path.join(root, 'codex.exe');
    const desktop = path.join(root, 'WindowsApps', pkg, 'app', 'resources', 'codex.exe');
    await mkdir(path.dirname(desktop), { recursive: true });
    await writeFile(old, '');
    await writeFile(desktop, '');
    let registered = false;
    let timeouts = 0;
    const mock = t.mock.method(childProcess, 'spawnSync', (file, args) => {
      if (file.endsWith('reg.exe')) return { status: 0, stdout: registered ? 'HKCU\\Packages\\' + pkg + '\r\n' : '' };
      if (file.endsWith('powershell.exe')) { timeouts++; return { status: null }; }
      assert.deepEqual(args, ['--version']);
      return { status: 0, stdout: 'codex-cli ' + (file === desktop ? '0.177.1' : '0.175.0') };
    });
    syncBuiltinESMExports();
    t.after(async () => {
      mock.mock.restore();
      syncBuiltinESMExports();
      await rm(root, { recursive: true, force: true });
    });
    const pick = (refresh = false) => resolveCommand('codex', [], env, refresh).command;
    assert.equal(pick(), old);
    registered = true;
    assert.equal(pick(true), desktop);
    assert.equal(timeouts, 1);
    registered = false;
    assert.equal(pick(true), desktop);
    await rm(desktop);
    assert.equal(pick(true), old);
    assert.equal(resolveCommand(old, [], env, true).command, old);
  });

// Isolated stdio App Server. No live accounts, network requests or model turns.
async function fixture(t, scenario) {
  const root = await mkdtemp(path.join(tmpdir(), 'agy-login-'));
  const home = process.env.CODEX_HOME;
  process.env.CODEX_HOME = root;
  const auth = path.join(root, 'auth.json');
  const log = path.join(root, 'requests');
  await writeFile(auth, 'initial');
  const server = path.join(root, 'server.cjs');
  await writeFile(server, String.raw`
    const fs = require('node:fs');
    const [log, scenario] = process.argv.slice(2);
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) return;
      fs.appendFileSync(log, JSON.stringify({ pid: process.pid, method, refresh: params?.refreshToken }) + '\n');
      let result = {};
      if (method === 'initialize') result.userAgent = String(process.pid);
      if (method === 'account/read') {
        result.account = { type: 'chatgpt' };
        global.refreshed = params.refreshToken;
      }
      if (method === 'account/rateLimits/read' && (scenario === 'denied' || (scenario === 'expired' && !global.refreshed))) {
        console.log(JSON.stringify({ id, error: { code: -32000, message: 'workspace routing discovery unauthorized (401)' } }));
        return;
      }
      if (method === 'thread/start') result.thread = { id: 'thread-1' };
      if (method === 'turn/start') result.turn = { id: 'turn-1' };
      if (method === 'model/list') result.data = [{ model: 'model-' + process.pid }];
      console.log(JSON.stringify({ id, result }));
    });
  `);
  const config = options(['--state-dir', root, '--allow-root', root, '--codex', process.execPath], {});
  config.commandArgs = [server, log, scenario];
  const client = new CodexClient(config);
  const manager = new Manager(config, client);
  t.after(async () => {
    if (home === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = home;
    await manager.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const requests = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const task = { cwd: root, request_id: 'unique', prompt: 'test' };
  return { client, manager, auth, task, requests };
}

test('a changed login reloads the catalog only after the running turn ends', async t => {
  const { client, manager, auth, task } = await fixture(t, 'ok');
  const { data: before } = await manager.listModels();
  const s = await manager.start(task);
  await writeFile(auth, 'switched workspace');
  assert.deepEqual((await manager.listModels()).data, before);
  assert.equal(manager.activeCount(), 1);
  client.receive({ method: 'turn/completed', params: { threadId: s.thread_id, turn: { id: s.turn_id, status: 'completed' } } });
  assert.notDeepEqual((await manager.listModels()).data, before);
  assert.equal(manager.get(s.conversation_id).status, 'completed');
});

test('401 reconnects and refreshes once before sending exactly one task', async t => {
  const { manager, task, requests } = await fixture(t, 'expired');
  const s = await manager.start(task);
  assert.equal(s.status, 'running');
  assert.equal((await manager.start(task)).deduplicated, true);
  const calls = await requests();
  const probes = calls.filter(c => c.method === 'account/read');
  assert.deepEqual(probes.map(c => c.refresh), [false, true]);
  assert.notEqual(probes[0].pid, probes[1].pid);
  assert.deepEqual(calls.filter(c => c.method.endsWith('/start')).map(c => c.method), ['thread/start', 'turn/start']);
});

test('persistent 401 stops before creating a thread or saving a failed task', async t => {
  const { manager, task, requests } = await fixture(t, 'denied');
  await assert.rejects(manager.start(task), /401/);
  const calls = await requests();
  assert.equal(calls.filter(c => c.method === 'initialize').length, 2);
  assert.equal(calls.some(c => c.method.endsWith('/start')), false);
  assert.equal(manager.sessions.size, 0);
});

test('a late 401 invalidates the next connection without replaying the submitted turn', async t => {
  const { manager, client, task, requests } = await fixture(t, 'ok');
  const s = await manager.start(task);
  client.receive({ method: 'turn/completed', params: { threadId: s.thread_id,
    turn: { id: s.turn_id, status: 'failed', error: { message: 'workspace routing discovery unauthorized (401)' } } } });
  await manager.listModels();
  const calls = await requests();
  assert.equal(calls.filter(c => c.method === 'initialize').length, 2);
  assert.equal(calls.filter(c => c.method === 'turn/start').length, 1);
  assert.equal(manager.get(s.conversation_id).status, 'failed');
});

test('model discovery leaves health and concurrent console reconnects responsive', async t => {
  const { client, manager } = await fixture(t, 'ok');
  const daemon = await startDaemon(manager.config, client);
  const original = client.resolveLaunch.bind(client);
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const probing = new Promise(resolve => { entered = resolve; });
  const start = client.start.bind(client);
  let starts = 0, probes = 0;
  t.mock.method(client, 'start', () => {
    if (++starts === 2) entered();
    return start();
  });
  t.mock.method(client, 'resolveLaunch', async () => {
    probes++;
    await gate;
    return original();
  });
  const requests = [api(daemon.runtime, 'codex_models'), api(daemon.runtime, 'codex_models')];
  try {
    await probing;
    assert.equal(await health(daemon.runtime), true);
    const clients = await Promise.all([ensureRuntime(manager.config), ensureRuntime(manager.config)]);
    assert.ok(clients.every(r => r.pid === daemon.runtime.pid && r.url === daemon.runtime.url));
    assert.equal((await api(daemon.runtime, 'codex_console_list')).conversations.length, 0);
    release();
    const [a, b] = await Promise.all(requests);
    assert.deepEqual(a.data, b.data);
    assert.equal(probes, 1);
  } finally {
    release();
    await Promise.allSettled(requests);
    await daemon.close();
  }
});

test('a task starting during version discovery prevents replacement of the current server', async t => {
  const { client, manager, auth } = await fixture(t, 'ok');
  await manager.listModels();
  const pid = client.child.pid;
  await writeFile(auth, 'changed credentials');
  const original = client.resolveLaunch.bind(client);
  const mock = t.mock.method(client, 'resolveLaunch', async () => {
    const result = await original();
    manager.locks.set('workspace:busy', true);
    return result;
  });
  await manager.listModels();
  assert.equal(client.child.pid, pid);
  mock.mock.restore();
  manager.locks.clear();
  await manager.listModels();
  assert.notEqual(client.child.pid, pid);
});
