import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { TOOLS } from '../plugin/src/tools.mjs';
import { VERSION } from '../plugin/src/version.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const plugin = JSON.parse(readFileSync(path.join(root, 'plugin/plugin.json'), 'utf8'));

test('repository and CLI metadata use the installed MCP entry point and version', () => {
  assert.equal(manifest.version, VERSION);
  assert.equal(plugin.version, VERSION);
  assert.equal(manifest.name, plugin.name);
  assert.equal(manifest.bin[manifest.name], manifest.main);
  const entry = readFileSync(path.join(root, manifest.main), 'utf8');
  assert.ok(entry.startsWith('#!/usr/bin/env node\n'));
});

test('node . discovers all tools over clean stdio and exits on EOF with Codex unavailable', t => {
  const home = mkdtempSync(path.join(tmpdir(), 'agy stdio-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = path.join(home, 'state');
  const messages = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {},
      clientInfo: { name: 'stdio-test', version: '1' } } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list', params: {} },
    { id: 3, method: 'ping' },
  ];
  const input = messages.map(m => JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n').join('');
  const result = spawnSync(process.execPath, ['.'], {
    cwd: root, input, encoding: 'utf8', timeout: 20000, windowsHide: true,
    env: {
      SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
      CODEX_HOME: path.join(home, 'codex'), CODEX_BRIDGE_STATE_DIR: state,
      CODEX_BRIDGE_CODEX: path.join(home, 'missing-codex'),
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.endsWith('\n'));
  const replies = result.stdout.slice(0, -1).split('\n').map(line => JSON.parse(line));
  assert.deepEqual(replies.map(r => r.id), [1, 2, 3]);
  assert.ok(replies.every(r => r.jsonrpc === '2.0' && r.result));
  assert.equal(replies[0].result.protocolVersion, '2025-06-18');
  assert.deepEqual(replies[0].result.serverInfo, { name: manifest.name, version: VERSION });
  assert.deepEqual(replies[1].result.tools, TOOLS);
  assert.deepEqual(replies[2].result, {});
  assert.equal(existsSync(state), false);
});
