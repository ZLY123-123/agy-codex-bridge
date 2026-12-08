#!/usr/bin/env node
import { options } from '../src/config.mjs';
import { serveMcp } from '../src/mcp.mjs';
import { startDaemon } from '../src/daemon.mjs';
import { ensureRuntime, readRuntime, api } from '../src/runtime.mjs';

async function waitForConversation(config) {
  const runtime = await readRuntime(config.stateDir).catch(error => {
    if (error.code === 'ENOENT' && config.fallbackStateDir) return readRuntime(config.fallbackStateDir);
    throw error;
  });
  const signal = config.timeoutMs === undefined ? undefined : AbortSignal.timeout(config.timeoutMs);
  try {
    while (true) {
      const result = await api(runtime, 'codex_wait', {
        conversation_id: config.conversationId, compact: true, timeout_ms: 30000,
      }, signal);
      if (!['starting', 'running'].includes(result.status)) return result;
    }
  } catch (error) {
    if (signal?.aborted) throw new Error(`Wait timed out after ${config.timeoutMs / 1000}s`, { cause: error });
    throw error;
  }
}

try {
  const config = options();
  if (config.mode === 'help') console.log(`Antigravity Codex Bridge\n\nnode bin/bridge.mjs [mcp|doctor|stop]\n  --allow-root PATH      Allowed project directory (repeatable)\n  --allow-any-root       Allow any existing local project directory (excluding filesystem roots)\n  --state-dir PATH       Shared state/discovery directory\n  --codex PATH           Codex executable (default: codex)\n  --codex-arg ARG        Argument before app-server (repeatable)\n  --request-timeout MS   App-server request timeout (default: 30000)\n\nnode bin/bridge.mjs wait <conversation_id> [--state-dir PATH] [--timeout-sec N]\n  Wait on the existing daemon and print the compact result as JSON.\n\nMCP stdout contains only JSON-RPC. Codex auth stays in your local Codex account.\nUse the same roots, command and state-dir in every MCP/extension client.`);
  else if (config.mode === 'mcp') await serveMcp(config);
  else if (config.mode === 'wait') console.log(JSON.stringify(await waitForConversation(config)));
  else if (config.mode === 'daemon') {
    const daemon = await startDaemon(config);
    const close = () => daemon.close().catch(error => { console.error(error.message); process.exitCode = 1; });
    process.once('SIGINT', close); process.once('SIGTERM', close);
    console.error('Codex bridge daemon ready (loopback only)');
  } else if (config.mode === 'doctor') console.log(JSON.stringify(await api(await ensureRuntime(config), 'codex_diagnose'), null, 2));
  else if (config.mode === 'stop') {
    const runtime = await readRuntime(config.stateDir);
    const res = await fetch(runtime.url + '/shutdown', { method: 'POST', headers: { Authorization: `Bearer ${runtime.token}` } });
    if (!res.ok) throw new Error(`Shutdown failed: HTTP ${res.status}`);
    console.log('Bridge stopped.');
  }
} catch (error) { console.error(error.message); process.exitCode = 1; }
