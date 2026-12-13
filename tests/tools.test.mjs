import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { options } from '../plugin/src/config.mjs';
import { startDaemon } from '../plugin/src/daemon.mjs';
import { serveMcp } from '../plugin/src/mcp.mjs';

// Keep the MCP transport, loopback daemon and persistence real. Substitute only Codex.
class FakeCodex extends EventEmitter {
  requests = [];
  responses = [];
  refreshRuntime() { return true; }
  checkAccess() { return 'verified'; }
  start() { return { userAgent: 'test-codex' }; }
  close() {}
  respond(id, result) { this.responses.push({ id, result }); }
  async request(method, params) {
    this.requests.push({ method, params });
    switch (method) {
      case 'thread/start': return { thread: { id: 'thread-' + this.requests.length } };
      case 'thread/resume': return { thread: { id: params.threadId, turns: [] } };
      case 'turn/start': return { turn: { id: 'turn-' + this.requests.length } };
      case 'turn/steer': return {};
      case 'turn/interrupt': return {};
      case 'thread/read': return { thread: { id: params.threadId, turns: [this.lastTurn] } };
      case 'model/list': return params.cursor === 'next'
        ? { data: [{ id: 'second' }] }
        : { data: [{ id: 'first' }, { id: 'hidden', hidden: true }], nextCursor: 'next' };
      default: throw new Error('Unexpected Codex request: ' + method);
    }
  }
}

async function setup(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'agy-tools-')));
  const cwd = path.join(root, 'project');
  const other = path.join(root, 'other');
  await mkdir(cwd);
  await mkdir(other);
  const config = options(['--state-dir', path.join(root, 'state'), '--allow-root', root], {});
  const client = new FakeCodex();
  const daemon = await startDaemon(config, client);
  const input = new PassThrough();
  const output = new PassThrough();
  const serving = serveMcp(config, input, output);
  t.after(async () => {
    input.end();
    await serving;
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  });

  let id = 0;
  async function request(method, params = {}) {
    const response = once(output, 'data', { signal: AbortSignal.timeout(5000) });
    input.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const [line] = await response;
    const message = JSON.parse(line);
    assert.equal(message.id, id);
    assert.equal(message.error, undefined);
    return message.result;
  }
  async function call(name, args = {}) {
    const result = await request('tools/call', { name, arguments: args });
    if (result.isError) throw new Error(result.content[0].text);
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  }
  await request('initialize');
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const brief = { kind: 'verification', user_request: 'Check build', goal: 'Check build',
    scope: ['project'], acceptance_criteria: ['Build passes'] };
  const task = { cwd, brief, request_id: 'initial', wait_ms: 0 };
  return { request, call, client, task, other, stateDir: config.stateDir };
}

test('tools/list reports four boolean hints for every tool and preserves console visibility', async t => {
  const { request } = await setup(t);
  const { tools } = await request('tools/list');
  const localReads = ['codex_wait', 'codex_result', 'codex_list', 'codex_read', 'codex_console_list', 'codex_diagnose'];
  const actions = ['codex_delegate', 'codex_send', 'codex_respond'];
  const names = [...localReads, ...actions, 'codex_models', 'codex_open', 'codex_recover', 'codex_cancel', 'codex_preferences'];
  assert.deepEqual(tools.map(tool => tool.name).sort(), names.sort());
  for (const { name, annotations } of tools) {
    assert.deepEqual(annotations, {
      readOnlyHint: localReads.includes(name) || name === 'codex_models',
      destructiveHint: actions.includes(name) || ['codex_cancel', 'codex_preferences'].includes(name),
      idempotentHint: !['codex_open', 'codex_cancel', 'codex_recover'].includes(name),
      openWorldHint: actions.includes(name) || ['codex_models', 'codex_diagnose'].includes(name),
    }, name);
  }
  const appTools = tools.filter(tool => tool._meta?.ui?.visibility?.join() === 'app');
  assert.deepEqual(appTools.map(tool => tool.name).sort(),
    ['codex_console_list', 'codex_diagnose', 'codex_models', 'codex_preferences', 'codex_read']);
});

test('codex_delegate and codex_send deduplicate retries and enforce review permissions', async t => {
  const { call, client, task } = await setup(t);
  const review = { ...task, brief: { ...task.brief, kind: 'review' } };
  await assert.rejects(call('codex_delegate', { ...review, sandbox: 'workspace-write' }), /read-only/);
  const session = await call('codex_delegate', review);
  assert.equal(client.requests[0].params.sandbox, 'read-only');
  assert.equal((await call('codex_delegate', review)).conversation_id, session.conversation_id);
  client.emit('notification', { method: 'turn/completed', params: {
    threadId: session.thread_id, turn: { id: session.turn_id, status: 'completed' },
  } });
  const followup = { conversation_id: session.conversation_id, prompt: 'Check again', request_id: 'next' };
  await call('codex_send', followup);
  assert.equal((await call('codex_send', followup)).deduplicated, true);
  await assert.rejects(call('codex_send', { ...followup, prompt: 'Changed' }), /different arguments/);
  assert.deepEqual(client.requests.map(r => r.method), ['thread/start', 'turn/start', 'turn/start']);
});

test('codex_list scopes history while codex_console_list and codex_open support the panel', async t => {
  const { call, task, other } = await setup(t);
  const first = await call('codex_delegate', task);
  await call('codex_delegate', { ...task, cwd: other, request_id: 'other' });
  await assert.rejects(call('codex_list'), /cwd is required/);
  const project = await call('codex_list', { cwd: task.cwd });
  assert.deepEqual(project.conversations.map(s => s.conversation_id), [first.conversation_id]);
  const opened = await call('codex_open', { conversation_id: first.conversation_id });
  assert.deepEqual(opened, { conversation_id: first.conversation_id, open_sequence: 1 });
  const all = await call('codex_console_list');
  assert.equal(all.conversations.length, 2);
  assert.equal(all.open_conversation, first.conversation_id);
});

test('codex_read, codex_wait and codex_result expose activity and paged output', async t => {
  const { call, task, client } = await setup(t);
  const session = await call('codex_delegate', task);
  const args = { conversation_id: session.conversation_id };
  const notify = (method, data) => client.emit('notification', {
    method, params: { threadId: session.thread_id, turnId: session.turn_id, ...data },
  });
  const item = { id: 'cmd', type: 'commandExecution', command: 'node --version' };
  notify('item/started', { item });
  notify('item/completed', { item: { ...item, status: 'completed', exitCode: 0 } });
  for (let i = 0; i < 420; i++) notify('item/commandExecution/outputDelta', { delta: 'x' });
  notify('item/completed', { item: { id: 'answer', type: 'agentMessage', text: 'build passed' } });
  notify('turn/completed', { turn: { id: session.turn_id, status: 'completed' } });
  const log = await call('codex_read', { ...args, activity_only: true });
  assert.deepEqual(log.events.map(e => e.type), ['item/completed', 'turn/completed']);
  const done = await call('codex_wait', { ...args, timeout_ms: 0 });
  assert.equal(done.status, 'completed');
  assert.equal(done.report.counts.commands, 1);
  assert.equal(done.report.unstructured, true);
  assert.equal(done.report.text, '');
  const { report } = await call('codex_result', { ...args, limit: 5 });
  const next = await call('codex_result', { ...args, offset: report.next_offset, report_id: report.report_id });
  assert.equal(report.text + next.report.text, 'build passed');
  await assert.rejects(call('codex_result', { ...args, offset: 5, report_id: 'stale' }), /Result changed/);
});

test('codex_respond consumes an approval once and codex_cancel targets the running turn', async t => {
  const { call, task, client } = await setup(t);
  const session = await call('codex_delegate', task);
  const args = { conversation_id: session.conversation_id };
  client.emit('request', { id: 77, method: 'item/commandExecution/requestApproval',
    params: { threadId: session.thread_id, command: 'node --version' } });
  const waiting = await call('codex_wait', { ...args, timeout_ms: 0 });
  assert.equal(waiting.status, 'waiting_approval');
  const reply = { ...args, request_id: waiting.pending_requests[0].request_id, decision: 'decline' };
  await call('codex_respond', reply);
  await assert.rejects(call('codex_respond', reply), /expired/);
  assert.deepEqual(client.responses, [{ id: 77, result: { decision: 'decline' } }]);
  await call('codex_cancel', args);
  assert.deepEqual(client.requests.at(-1), { method: 'turn/interrupt',
    params: { threadId: session.thread_id, turnId: session.turn_id } });
});

test('codex_recover reconciles a disconnected turn without replaying it', async t => {
  const { call, task, client } = await setup(t);
  const session = await call('codex_delegate', task);
  client.emit('disconnect', 'connection closed');
  client.lastTurn = { id: session.turn_id, status: 'completed', items: [] };
  const recovered = await call('codex_recover', { conversation_id: session.conversation_id });
  assert.equal(recovered.status, 'completed');
  assert.deepEqual(client.requests.map(r => r.method), ['thread/start', 'turn/start', 'thread/read']);
});

test('codex_models paginates, codex_preferences persists settings and codex_diagnose reads the handshake', async t => {
  const { call, stateDir } = await setup(t);
  const catalog = await call('codex_models');
  assert.deepEqual(catalog.data.map(m => m.id), ['first', 'second']);
  const patch = { model: 'second', permission_mode: 'workspace-approval' };
  const saved = await call('codex_preferences', patch);
  assert.deepEqual(await call('codex_preferences', patch), saved);
  assert.deepEqual(await call('codex_preferences'), saved);
  assert.equal(JSON.parse(await readFile(path.join(stateDir, 'preferences.json'), 'utf8')).model, 'second');
  const diagnosis = await call('codex_diagnose');
  assert.equal(diagnosis.codex.userAgent, 'test-codex');
  assert.equal(diagnosis.codex.access, 'verified');
  assert.equal(diagnosis.preferences.model, 'second');
});

test('simple and detailed briefs keep distinct facts, ordered steps, boundaries and checks', async t => {
  const { call, client, task, other } = await setup(t);
  await assert.rejects(call('codex_delegate', { ...task, brief: { goal: '  ' } }), /goal/);
  await assert.rejects(call('codex_delegate', { ...task, brief: { goal: 'Choose a product', kind: 'research' } }), /kind/);
  await call('codex_delegate', { ...task, brief: { goal: '修复导出按钮' } });
  const simple = client.requests.at(-1).params.input[0].text;
  assert.match(simple, /修复导出按钮/);
  assert.doesNotMatch(simple, /## (Background|Scope|Acceptance|Constraints)/);
  const brief = { ...task.brief, context: 'Baseline 0.50; new result 0.49', constraints: ['Protect raw data'],
    assumptions: ['Verify the parser hypothesis'], plan: ['Capture', 'Restart', 'Capture'] };
  await call('codex_delegate', { ...task, cwd: other, brief, request_id: 'detail' });
  const { input, outputSchema } = client.requests.at(-1).params;
  assert.equal(input[0].text.split(brief.goal).length, 2);
  for (const fact of [brief.context, ...brief.constraints, ...brief.assumptions, ...brief.acceptance_criteria]) {
    assert.ok(input[0].text.includes(fact));
  }
  assert.match(input[0].text, /Capture\n- Restart\n- Capture/);
  assert.deepEqual(outputSchema.required, ['summary', 'checks', 'open_issues']);
  assert.equal(outputSchema.additionalProperties, false);
});

test('switching to review resumes read-only and explicit list replacements clear obsolete requirements', async t => {
  const { call, client, task } = await setup(t);
  const start = await call('codex_delegate', { ...task, brief: { ...task.brief, kind: 'implementation', assumptions: ['cache miss'] } });
  client.emit('notification', { method: 'turn/completed', params: {
    threadId: start.thread_id, turn: { id: start.turn_id, status: 'completed' },
  } });
  const followup = { conversation_id: start.conversation_id, request_id: 'review', prompt: 'Audit the parser',
    brief: { kind: 'review', assumptions: [], acceptance_criteria: ['Report paths and lines'] } };
  await call('codex_send', followup);
  assert.equal(client.requests.at(-2).method, 'thread/resume');
  assert.equal(client.requests.at(-2).params.sandbox, 'read-only');
  const prompt = client.requests.at(-1).params.input[0].text;
  assert.match(prompt, /cleared/);
  assert.match(prompt, /Report paths and lines/);
  assert.doesNotMatch(prompt, /Build passes|cache miss/);
});

test('steering and rework send only changes, keep the full review brief and deduplicate retries', async t => {
  const { call, client, task } = await setup(t);
  const brief = { ...task.brief, kind: 'review', context: 'Known baseline', constraints: ['Keep source intact'] };
  const start = await call('codex_delegate', { ...task, brief });
  const args = { conversation_id: start.conversation_id };
  const steer = { ...args, mode: 'steer', request_id: 'steer', brief, prompt: 'Check the logs first' };
  await call('codex_send', steer);
  assert.equal(client.requests.at(-1).method, 'turn/steer');
  assert.equal(client.requests.at(-1).params.input[0].text, steer.prompt);
  assert.equal(client.requests.at(-1).params.outputSchema, undefined);
  client.emit('notification', { method: 'turn/completed', params: {
    threadId: start.thread_id, turn: { id: start.turn_id, status: 'completed' },
  } });
  const patch = { acceptance_criteria: ['Build passes', 'Exit 0'] };
  const redo = { ...args, mode: 'rework', request_id: 'redo', prompt: 'Exit 1 on Windows. Recheck.', brief: patch };
  await assert.rejects(call('codex_send', { ...redo, sandbox: 'workspace-write' }), /read-only/);
  await call('codex_send', redo);
  const turn = client.requests.at(-1).params;
  assert.match(turn.input[0].text, /Rework.*\nExit 1/);
  assert.match(turn.input[0].text, /Exit 0/);
  assert.doesNotMatch(turn.input[0].text, /Build passes|Known baseline|Keep source intact/);
  assert.deepEqual(turn.outputSchema, client.requests[1].params.outputSchema);
  assert.equal((await call('codex_send', redo)).deduplicated, true);
  const saved = await call('codex_read', args);
  assert.deepEqual(saved.brief, { ...brief, ...patch });
  assert.equal(saved.coordination.brief_revision, 2);
  assert.equal(saved.messages.at(-1).text, turn.input[0].text);
});

test('a replacement thread receives explicit handoff evidence and never imports other project history', async t => {
  const { call, client, task, other } = await setup(t);
  await call('codex_delegate', { ...task, brief: { goal: 'unrelated experiment' } });
  const handoff = { completed: 'Tests passed', uncertain: 'Build may have finished', remaining: 'Verify artifact hash' };
  const args = { ...task, cwd: other, request_id: 'handoff', brief: { goal: 'Release app', handoff } };
  await assert.rejects(call('codex_delegate', { ...args, brief: { goal: 'Release app', handoff: {} } }), /completed/);
  await call('codex_delegate', args);
  const prompt = client.requests.at(-1).params.input[0].text;
  for (const fact of Object.values(handoff)) assert.ok(prompt.includes(fact));
  assert.doesNotMatch(prompt, /unrelated experiment/);
});

test('compact report isolates verified outcomes from commentary and keeps full evidence available', async t => {
  const { call, client, task } = await setup(t);
  const s = await call('codex_delegate', task);
  const args = { conversation_id: s.conversation_id };
  const notify = (method, data) => client.emit('notification', {
    method, params: { threadId: s.thread_id, turnId: s.turn_id, ...data },
  });
  const report = { summary: 'Parser fixed', checks: ['node --test: 5 passed'], open_issues: ['Windows runner offline'] };
  for (const [phase, text] of [['commentary', 'Exploring a possible explanation'], ['final_answer', JSON.stringify(report)]]) {
    notify('item/completed', { item: { id: phase, type: 'agentMessage', phase, text } });
  }
  notify('turn/completed', { turn: { id: s.turn_id, status: 'completed' } });
  const compact = (await call('codex_wait', { ...args, timeout_ms: 0 })).report;
  assert.equal(compact.text, report.summary);
  assert.deepEqual(compact.checks, report.checks);
  assert.deepEqual(compact.open_issues, report.open_issues);
  assert.match((await call('codex_result', args)).report.text, /possible explanation/);
});
