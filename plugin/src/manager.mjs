import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { allowedDirectory, DEFAULT_WAIT_MS } from './config.mjs';
import { buildFollowUpPrompt, coordinationState, REPORT_SCHEMA } from './orchestration.mjs';
import { compactResult, resultPage, resultSnapshot, observedEvidence } from './results.mjs';
import { updateBrief } from './tasks.mjs';
import { loadActivity, recordActivity } from './activity.mjs';

const active = new Set(['running', 'starting', 'waiting_approval', 'unknown']);
const approvalMethods = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'mcpServer/elicitation/request',
]);
const permissionModes = new Set(['workspace-approval', 'workspace-auto', 'full-access']);
function resolvePermissions(mode = 'workspace-approval') {
  if (mode === 'full-access') return { sandbox: 'danger-full-access', approvalPolicy: 'on-request', autoApprove: true };
  if (mode === 'workspace-auto') return { sandbox: 'workspace-write', approvalPolicy: 'on-request', autoApprove: true };
  return { sandbox: 'workspace-write', approvalPolicy: 'on-request', autoApprove: false };
}
function fingerprint(value) {
  const canonical = v => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, canonical(v[key])])) : v;
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}
function bounded(items, budget, latest = false) {
  const output = []; let size = 0;
  for (const original of latest ? [...items].reverse() : items) {
    const item = typeof original.text === 'string' && original.text.length > 18000
      ? { ...original, text: original.text.slice(0, 18000) + '\n[Message truncated in panel; full history remains in Codex]', truncated: true } : original;
    const bytes = Buffer.byteLength(JSON.stringify(item));
    if (size + bytes > budget) break;
    size += bytes; output.push(item);
  }
  return latest ? output.reverse() : output;
}
export class Manager {
  constructor(config, client) {
    this.config = config;
    this.client = client;
    this.sessions = new Map();
    this.requests = new Map();
    this.operations = new Map();
    this.locks = new Map();
    this.openSequence = 0;
    this.openConversation = null;
    this.preferences = { model: null, reasoning_effort: null, service_tier: null, allow_dynamic_effort: false, permission_mode: 'workspace-approval' };
    this.flushChain = Promise.resolve();
    this.preferencesQueue = Promise.resolve();
    client.on('notification', msg => this.notification(msg));
    client.on('request', msg => this.serverRequest(msg));
    client.on('disconnect', reason => {
      if (this.closing) return;
      this.requests.clear();
      for (const s of this.sessions.values()) {
        s.loaded = false;
        s.pendingRequests = [];
        if (active.has(s.status)) { s.status = 'disconnected'; this.event(s, 'disconnect', { message: reason }); }
      }
    });
  }
  async load() {
    try {
      const data = JSON.parse(await fs.readFile(path.join(this.config.stateDir, 'sessions.json'), 'utf8'));
      for (const session of data.sessions || []) {
        loadActivity(session);
        session.loaded = false;
        session.pendingRequests = [];
        if (session.brief) updateBrief(session, session.brief);
        if (active.has(session.status)) session.status = 'disconnected';
        this.sessions.set(session.id, session);
      }
    } catch (error) { if (error.code !== 'ENOENT') throw new Error(`Cannot read session state: ${error.message}`); }
    try {
      const prefs = JSON.parse(await fs.readFile(path.join(this.config.stateDir, 'preferences.json'), 'utf8'));
      if (prefs && typeof prefs === 'object') {
        this.preferences = {
          model: typeof prefs.model === 'string' && prefs.model.trim() ? prefs.model.trim() : null,
          reasoning_effort: typeof prefs.reasoning_effort === 'string' && prefs.reasoning_effort.trim() ? prefs.reasoning_effort.trim() : null,
          service_tier: prefs.service_tier === 'priority' ? 'priority' : null,
          allow_dynamic_effort: Boolean(prefs.allow_dynamic_effort),
          permission_mode: permissionModes.has(prefs.permission_mode) ? prefs.permission_mode : 'workspace-approval',
        };
      }
    } catch (error) { if (error.code !== 'ENOENT') throw new Error(`Cannot read preferences: ${error.message}`); }
  }
  async savePreferences(preferences) {
    const filename = path.join(this.config.stateDir, 'preferences.json');
    const temp = filename + '.' + process.pid + '.tmp';
    await fs.mkdir(this.config.stateDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(temp, JSON.stringify(preferences, null, 2) + '\n', { mode: 0o600 });
    await fs.rename(temp, filename);
  }
  updatePreferences(patch = {}) {
    const update = this.preferencesQueue.catch(() => {}).then(async () => {
      const next = { ...this.preferences };
      if ('model' in patch) next.model = typeof patch.model === 'string' && patch.model.trim() ? patch.model.trim() : null;
      if ('reasoning_effort' in patch) next.reasoning_effort = typeof patch.reasoning_effort === 'string' && patch.reasoning_effort.trim() ? patch.reasoning_effort.trim() : null;
      if ('service_tier' in patch) next.service_tier = patch.service_tier === 'priority' ? 'priority' : null;
      if ('allow_dynamic_effort' in patch) next.allow_dynamic_effort = Boolean(patch.allow_dynamic_effort);
      if ('permission_mode' in patch && permissionModes.has(patch.permission_mode)) next.permission_mode = patch.permission_mode;
      await this.savePreferences(next);
      this.preferences = next;
      return { preferences: next };
    });
    this.preferencesQueue = update;
    return update;
  }
  async listModels() {
    await this.startEngine();
    const data = [];
    let cursor;
    do {
      const page = await this.client.request('model/list', { ...(cursor ? { cursor } : {}) });
      for (const item of page.data || []) if (!item.hidden) data.push(item);
      if (page.nextCursor === cursor) break;
      cursor = page.nextCursor;
    } while (cursor);
    return { data, preferences: this.preferences };
  }
  save() {
    this.flushChain = this.flushChain.catch(() => {}).then(async () => {
      const filename = path.join(this.config.stateDir, 'sessions.json');
      const temp = filename + '.' + process.pid + '.tmp';
      await fs.writeFile(temp, JSON.stringify({ version: 1, sessions: [...this.sessions.values()] }), { mode: 0o600 });
      await fs.rename(temp, filename);
    });
    this.flushChain.catch(error => { console.error(`Session persistence failed: ${error.message}`); });
    return this.flushChain;
  }
  event(s, type, data = {}, activityData = data) {
    if (this.closing) return;
    s.updatedAt = new Date().toISOString();
    recordActivity(s, type, activityData, s.updatedAt);
    s.events.push({ cursor: ++s.cursor, type, data, at: s.updatedAt });
    if (s.events.length > 400) s.events.splice(0, s.events.length - 400);
    if (s.messages.length > 800) s.messages.splice(0, s.messages.length - 800);
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.save(), 150);
  }
  activeCount() {
    return [...this.sessions.values()].filter(s => active.has(s.status)).length;
  }
  async startEngine(turnLock, verifyAccess = Boolean(turnLock)) {
    const idle = () => this.locks.size === Number(this.locks.has(turnLock)) && this.activeCount() === 0;
    // Console model queries and diagnostics should see a just-installed desktop update.
    const canSwitch = idle();
    if (!this.client.refreshRuntime(canSwitch, canSwitch && !turnLock) && turnLock) {
      throw new Error('Codex 版本或登录状态已变化，请等当前任务结束后再派单。');
    }
    let handshake = await this.client.start();
    if (!verifyAccess) return handshake;
    let access = await this.client.checkAccess();
    // Let Codex refresh its own credentials once, before any thread or turn mutation.
    if (access === 'unauthorized' && this.client.refreshRuntime(idle())) {
      handshake = await this.client.start();
      access = await this.client.checkAccess(true);
      if (access === 'unverified') throw new Error('Codex 重新连接后仍需确认授权，请运行自检。');
    }
    if (access === 'unauthorized') throw new Error('Codex 工作空间授权失败（401）。请在官方 Codex 中确认当前工作空间和登录状态，再运行自检。');
    if (access === 'signed_out') throw new Error('请先在官方 Codex 中登录并选择工作空间，再运行自检。');
    return { ...handshake, access };
  }
  checkAllowed(cwd) {
    return allowedDirectory(cwd, this.config.roots, this.config.allowAnyRoot);
  }
  get(id) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Unknown conversation: ${id}. Use codex_list.`);
    this.checkAllowed(s.cwd);
    return s;
  }
  summary(s) {
    return { conversation_id: s.id, thread_id: s.threadId, title: s.title, cwd: s.cwd, status: s.status,
      turn_id: s.turnId, model: s.model, reasoning_effort: s.reasoningEffort || null, service_tier: s.serviceTier || null,
      created_at: s.createdAt, updated_at: s.updatedAt, cursor: s.cursor,
      pending_requests: s.pendingRequests, error: s.error || null,
      brief_kind: s.brief?.kind || null, brief_goal: s.brief?.goal || null,
      coordination: coordinationState(s) };
  }
  async locked(id, fn) {
    if (this.locks.has(id)) throw new Error('Another operation is in progress for this conversation; query its state before retrying');
    this.locks.set(id, true);
    try { return await fn(); } finally { this.locks.delete(id); }
  }
  async idempotent(name, args, fn) {
    const requestId = args.request_id;
    if (!requestId) return fn();
    const key = name + ':' + requestId;
    const digest = fingerprint(args);
    for (const s of this.sessions.values()) {
      const previous = (s.receipts || []).find(r => r.key === key);
      if (previous) {
        if (previous.fingerprint !== digest) throw new Error('request_id was already used with different arguments');
        return { ...this.summary(s), deduplicated: true };
      }
    }
    const pending = this.operations.get(key);
    if (pending) {
      if (pending.fingerprint !== digest) throw new Error('request_id was already used with different arguments');
      return pending.promise;
    }
    const promise = fn().then(async result => {
      const s = this.get(result.conversation_id);
      s.receipts ??= [];
      if (!s.receipts.some(r => r.key === key)) s.receipts.push({ key, fingerprint: digest });
      s.receipts = s.receipts.slice(-100);
      await this.save();
      return result;
    });
    this.operations.set(key, { fingerprint: digest, promise });
    try { return await promise; } finally { this.operations.delete(key); }
  }
  recordIntent(s, name, args) {
    if (!args.request_id) return;
    const key = name + ':' + args.request_id;
    if (!(s.receipts || []).some(r => r.key === key)) {
      s.receipts ??= [];
      s.receipts.push({ key, fingerprint: fingerprint(args) });
      s.receipts = s.receipts.slice(-100);
    }
  }
  list() {
    const sorted = [...this.sessions.values()].filter(s => {
      try { this.checkAllowed(s.cwd); return true; } catch { return false; }
    }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const recentCwds = [...new Set(sorted.map(s => s.cwd).filter(Boolean))];
    return { conversations: sorted.map(s => this.summary(s)),
      open_sequence: this.openSequence, open_conversation: this.openConversation,
      allowed_roots: this.config.roots, allow_any_root: Boolean(this.config.allowAnyRoot),
      recent_cwds: recentCwds, preferences: this.preferences };
  }
  listProject(directory) {
    const cwd = this.checkAllowed(directory);
    const conversations = [...this.sessions.values()]
      .filter(s => path.relative(cwd, s.cwd) === '')
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(s => this.summary(s));
    return { cwd, conversations };
  }
  async start(args) {
    return this.idempotent('start', args, async () => {
      const cwd = this.checkAllowed(args.cwd);
      if (this.locks.has('workspace:' + cwd)) throw new Error('This workspace already has a task starting. Query codex_list before retrying.');
      this.locks.set('workspace:' + cwd, true);
      try {
      this.checkWorkspace(cwd);
      await this.startEngine('workspace:' + cwd);
      const chosenModel = args.model ?? this.preferences.model ?? null;
      let chosenEffort = args.reasoning_effort ?? this.preferences.reasoning_effort ?? null;
      const chosenTier = args.service_tier !== undefined
        ? (args.service_tier === 'priority' ? 'priority' : null)
        : (this.preferences.service_tier ?? null);
      const perm = resolvePermissions(this.preferences.permission_mode);
      const chosenSandbox = args.sandbox || perm.sandbox;
      const result = await this.client.request('thread/start', {
        cwd,
        ...(chosenModel ? { model: chosenModel } : {}),
        ...(chosenTier ? { serviceTier: chosenTier } : {}),
        approvalPolicy: perm.approvalPolicy, sandbox: chosenSandbox,
      });
      if (!result.thread?.id) throw new Error('Codex did not return a thread id');
      const effectiveModel = chosenModel || result.model || null;
      const suggested = args.reasoning_effort === undefined && this.preferences.allow_dynamic_effort
        ? args.suggested_reasoning_effort : null;
      if (suggested && await this.validateEffort(effectiveModel, suggested, true)) chosenEffort = suggested;
      else await this.validateEffort(effectiveModel, chosenEffort);
      const now = new Date().toISOString();
      const s = { id: randomUUID(), threadId: result.thread.id, cwd, model: effectiveModel, sandbox: chosenSandbox, approvalPolicy: perm.approvalPolicy,
        title: args.title || args.prompt.slice(0, 60), status: 'idle', createdAt: now, updatedAt: now,
        turnId: null, cursor: 0, activityCursor: 0, activity: [], messages: [], events: [], pendingRequests: [], receipts: [], loaded: true,
        brief: null, evidence: [], reasoningEffort: chosenEffort || null, serviceTier: chosenTier || null };
      if (args.brief) updateBrief(s, args.brief);
      this.sessions.set(s.id, s);
      this.recordIntent(s, 'start', args);
      this.event(s, 'conversation_created');
      await this.save();
      await this.turn(s, args.prompt);
      this.openConversation = s.id;
      return this.summary(s);
      } finally { this.locks.delete('workspace:' + cwd); }
    });
  }
  checkWorkspace(cwd, ownId) {
    if ([...this.sessions.values()].some(s => s.id !== ownId && s.cwd === cwd && active.has(s.status))) {
      throw new Error('This workspace already has an active Codex turn. Wait, cancel it, or use a separate worktree.');
    }
  }
  async turn(s, prompt) {
    this.checkWorkspace(s.cwd, s.id);
    s.status = 'starting';
    s.error = null;
    s.turnId = null;
    s.resultStartId = randomUUID();
    s.messages.push({ id: s.resultStartId, role: 'user', text: prompt, at: new Date().toISOString() });
    this.event(s, 'user_message', { text: prompt });
    // Persist intent before sending a mutation. On a timeout its result is
    // deliberately unknown, never silently re-submitted.
    await this.save();
    try {
      const perm = resolvePermissions(this.preferences.permission_mode);
      const result = await this.client.request('turn/start', {
        threadId: s.threadId,
        outputSchema: REPORT_SCHEMA,
        input: [{ type: 'text', text: prompt }],
        approvalPolicy: s.approvalPolicy || perm.approvalPolicy,
        ...(s.model ? { model: s.model } : {}),
        ...(s.reasoningEffort ? { effort: s.reasoningEffort } : {}),
        ...(s.serviceTier ? { serviceTier: s.serviceTier } : {}),
      });
      s.turnId = result.turn.id;
      if (s.status === 'starting') s.status = 'running';
      await this.save();
    } catch (error) {
      s.status = error.uncertain ? 'unknown' : 'failed';
      s.error = error.message;
      this.event(s, 'error', { message: error.message });
      await this.save();
      // Return the existing conversation id so callers can inspect uncertainty.
    }
  }
  async ensureLoaded(s, turnLock) {
    if (turnLock) await this.startEngine(turnLock);
    else await this.client.start();
    if (!s.loaded) {
      if (['disconnected', 'unknown'].includes(s.status)) {
        await this.inspectRecovery(s);
        if (s.status === 'unknown') throw new Error(s.error);
      }
      const perm = resolvePermissions(this.preferences.permission_mode);
      const effectiveSandbox = s.sandbox || perm.sandbox;
      const effectiveApproval = perm.approvalPolicy;
      const result = await this.client.request('thread/resume', { threadId: s.threadId, cwd: s.cwd, approvalPolicy: effectiveApproval, sandbox: effectiveSandbox });
      s.approvalPolicy = effectiveApproval;
      s.loaded = true;
      this.hydrate(s, result.thread);
    }
  }
  async validateEffort(model, effort, optional = false) {
    if (!effort) return;
    let cursor;
    do {
      const catalog = await this.client.request('model/list', { ...(cursor ? { cursor } : {}) });
      const selected = (catalog.data || []).find(m => m.model === model || m.id === model);
      if (selected) {
        const supported = (selected.supportedReasoningEfforts || []).map(x => x.reasoningEffort);
        if (supported.includes(effort)) return true;
        if (optional) return false;
        throw new Error(`Model ${model} does not support reasoning_effort=${effort} (supported: ${supported.join(', ')}).`);
      }
      if (catalog.nextCursor === cursor) break;
      cursor = catalog.nextCursor;
    } while (cursor);
    if (optional) return false;
    throw new Error(`Model ${model} was not found in the Codex model catalog.`);
  }
  async inspectRecovery(s) {
    const { thread } = await this.client.request('thread/read', { threadId: s.threadId, includeTurns: true });
    if (!thread || thread.id !== s.threadId) throw new Error('Recovery returned an unexpected thread');
    const latest = thread.turns?.at(-1);
    const submitted = s.messages.find(m => m.id === s.resultStartId)?.text;
    const remotePrompt = (latest?.items || []).find(i => i.type === 'userMessage')?.content?.filter(c => c.type === 'text').map(c => c.text).join('\n');
    const matches = latest && (s.turnId ? latest.id === s.turnId : submitted && submitted === remotePrompt);
    if (!matches) {
      s.status = 'unknown';
      s.error = 'Failed to match the latest turn with Codex thread history.';
    } else {
      const terminal = { completed: 'completed', failed: 'failed', interrupted: 'cancelled' }[latest.status];
      s.turnId = latest.id;
      s.status = terminal || 'unknown';
      s.error = terminal ? latest.error?.message || null : 'Codex turn is still in progress.';
      for (const item of latest.items || []) if (item.type === 'agentMessage') {
        let message = s.messages.find(m => m.id === item.id);
        if (!message) { message = { id: item.id, role: 'assistant', at: new Date().toISOString() }; s.messages.push(message); }
        Object.assign(message, { text: item.text || '', turn_id: latest.id, ...(item.phase ? { phase: item.phase } : {}) });
      }
    }
    this.event(s, 'recovery_inspected', { status: s.status, turn_id: s.turnId });
    await this.save();
  }
  async recover(args) {
    return this.locked(args.conversation_id, async () => {
      const s = this.get(args.conversation_id);
      if (s.loaded && active.has(s.status) && s.status !== 'unknown') return this.read({ ...args, compact: true });
      await this.client.start();
      await this.inspectRecovery(s);
      return this.read({ ...args, compact: true });
    });
  }
  async send(args) {
    return this.idempotent('send', args, () => this.locked(args.conversation_id, async () => {
      const s = this.get(args.conversation_id);
      const brief = args.brief ? { ...s.brief, ...args.brief } : s.brief;
      const prompt = buildFollowUpPrompt(s.brief, args);
      if (args.mode === 'steer' && brief?.kind !== s.brief?.kind) throw new Error('Change task type on the next turn.');
      await this.ensureLoaded(s, args.mode !== 'steer' ? args.conversation_id : undefined);
      if (args.mode === 'steer' && (args.model || args.reasoning_effort || args.service_tier || args.sandbox)) throw new Error('Change model, effort, speed tier or sandbox on the next turn, not through steer');
      const nextModel = args.model || s.model;
      await this.validateEffort(nextModel, args.reasoning_effort);
      if (args.mode === 'steer') {
        if (s.status !== 'running' || !s.turnId) throw new Error('Steer requires a running turn');
        this.recordIntent(s, 'send', args);
        await this.save();
        try {
          await this.client.request('turn/steer', { threadId: s.threadId, expectedTurnId: s.turnId, input: [{ type: 'text', text: prompt }] });
        } catch (error) {
          if (error.uncertain) { s.status = 'unknown'; s.error = error.message; await this.save(); }
          throw error;
        }
        if (args.brief) updateBrief(s, brief);
        s.messages.push({ id: randomUUID(), role: 'user', text: prompt, at: new Date().toISOString(), steering: true });
        this.event(s, 'steered', { text: prompt });
      } else {
        if (active.has(s.status)) throw new Error('Conversation is active. Use mode=steer, wait, or cancel.');
        this.checkWorkspace(s.cwd, s.id);
        if (brief?.kind === 'review' && args.sandbox && args.sandbox !== 'read-only') throw new Error('Review continuation requires read-only sandbox');
        const perm = resolvePermissions(this.preferences.permission_mode);
        const targetSandbox = args.sandbox || (brief?.kind === 'review' ? 'read-only' : perm.sandbox);
        if (targetSandbox !== s.sandbox || perm.approvalPolicy !== s.approvalPolicy) {
          await this.client.request('thread/resume', { threadId: s.threadId, cwd: s.cwd, sandbox: targetSandbox, approvalPolicy: perm.approvalPolicy });
          s.sandbox = targetSandbox;
          s.approvalPolicy = perm.approvalPolicy;
        }
        if (args.brief) updateBrief(s, brief);
        if (args.model) s.model = args.model;
        if (args.reasoning_effort) s.reasoningEffort = args.reasoning_effort;
        if (args.service_tier !== undefined) s.serviceTier = args.service_tier === 'priority' ? 'priority' : null;
        this.recordIntent(s, 'send', args);
        await this.save();
        await this.turn(s, prompt);
      }
      await this.save();
      return this.summary(s);
    }));
  }
  hydrate(s, thread) {
    if (s.messages.length || !thread?.turns?.length) return;
    for (const turn of thread.turns) for (const item of turn.items || []) {
      const role = item.type === 'userMessage' ? 'user' : item.type === 'agentMessage' ? 'assistant' : null;
      if (role) s.messages.push({ id: item.id || randomUUID(), role, turn_id: turn.id, ...(item.phase ? { phase: item.phase } : {}),
        text: item.text || (item.content || []).map(c => c.text || '').join('\n'), at: s.createdAt });
    }
  }
  open(args = {}) {
    if (args.conversation_id) this.openConversation = this.get(args.conversation_id).id;
    this.openSequence++;
    return { open_sequence: this.openSequence, conversation_id: this.openConversation };
  }
  read(args) {
    const s = this.get(args.conversation_id);
    if (args.compact) return { ...this.summary(s), brief: s.brief || null, next_cursor: s.cursor, has_more: false, events_omitted: true };
    const after = args.after ?? 0;
    const source = args.activity_only ? s.activity : s.events;
    const events = bounded(source.filter(e => e.cursor > after).slice(0, 100), 100000);
    const oldest = source[0]?.cursor ?? 0;
    return { ...this.summary(s), brief: s.brief || null, messages: bounded(s.messages.slice(-150), 180000, true), events,
      next_cursor: events.at(-1)?.cursor ?? after, has_more: events.length > 0 && events.at(-1).cursor < source.at(-1).cursor,
      truncated: after > 0 && after < oldest - 1 };
  }
  async wait(args) {
    const s = this.get(args.conversation_id);
    const end = Date.now() + (args.timeout_ms ?? (args.compact ? DEFAULT_WAIT_MS : 15000));
    while (['starting', 'running'].includes(s.status) && Date.now() < end) {
      if (!args.compact && s.cursor > (args.after ?? 0)) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(200, end - Date.now())));
    }
    if (!args.compact) return this.read(args);
    return {
      conversation_id: s.id, status: s.status, next_cursor: s.cursor,
      ...(s.error ? { error: s.error } : {}),
      ...(s.pendingRequests.length ? { pending_requests: s.pendingRequests } : {}),
      ...(['completed', 'failed', 'cancelled'].includes(s.status) ? { report: compactResult(s) } : {}),
    };
  }
  result(args) {
    const s = this.get(args.conversation_id);
    return { ...this.summary(s), brief: s.brief || null,
      report: resultPage(s, args), evidence: resultSnapshot(s).evidence };
  }
  async cancel(args) {
    return this.locked(args.conversation_id, async () => {
      const s = this.get(args.conversation_id);
      if (!active.has(s.status)) return this.summary(s);
      if (!s.turnId) throw new Error('Turn id is not known yet. Query again before cancelling.');
      await this.client.request('turn/interrupt', { threadId: s.threadId, turnId: s.turnId });
      // Wait for turn/completed before releasing the workspace lock.
      this.event(s, 'cancel_requested');
      return this.summary(s);
    });
  }
  async respond(args) {
    const s = this.get(args.conversation_id);
    const pending = this.requests.get(args.request_id);
    if (!pending || pending.sessionId !== s.id) throw new Error('Approval request expired or belongs to another conversation');
    let result;
    if (pending.method === 'item/commandExecution/requestApproval' || pending.method === 'item/fileChange/requestApproval') {
      if (!['accept', 'decline', 'cancel'].includes(args.decision)) throw new Error('decision must be accept, decline or cancel');
      result = { decision: args.decision };
    } else if (pending.method === 'mcpServer/elicitation/request') {
      if (!['accept', 'decline', 'cancel'].includes(args.decision)) throw new Error('decision must be accept, decline or cancel');
      const content = args.decision === 'accept'
        ? (args.content ?? (pending.params?.mode === 'url' ? null : {}))
        : null;
      result = { action: args.decision, ...(content !== null ? { content } : {}) };
    } else if (pending.method === 'item/permissions/requestApproval') {
      if (!['accept', 'decline', 'cancel'].includes(args.decision)) throw new Error('decision must be accept, decline or cancel');
      result = { permissions: args.decision === 'accept' ? (pending.params?.permissions || {}) : {}, scope: 'turn' };
    } else if (pending.method === 'item/tool/requestUserInput') {
      const answers = args.answers;
      if (!answers || typeof answers !== 'object' || Array.isArray(answers)) throw new Error('answers is required for requestUserInput');
      for (const q of pending.params.questions || []) {
        if (!Array.isArray(answers[q.id]?.answers) || !answers[q.id].answers.every(x => typeof x === 'string')) throw new Error(`Missing answers for question ${q.id}`);
      }
      result = { answers };
    } else throw new Error('Unsupported server request');
    this.client.respond(pending.id, result);
    this.requests.delete(args.request_id);
    s.pendingRequests = s.pendingRequests.filter(x => x.request_id !== args.request_id);
    s.status = s.pendingRequests.length ? 'waiting_approval' : 'running';
    this.event(s, 'approval_resolved', { request_id: args.request_id, decision: args.decision || 'answered' });
    await this.save();
    return this.summary(s);
  }
  buildAcceptResult(method, params, content) {
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      return { decision: 'accept' };
    }
    if (method === 'mcpServer/elicitation/request') {
      const payload = content ?? (params?.mode === 'url' ? null : {});
      return { action: 'accept', ...(payload !== null ? { content: payload } : {}) };
    }
    if (method === 'item/permissions/requestApproval') {
      return { permissions: params?.permissions || {}, scope: 'turn' };
    }
    return null;
  }
  canAutoApprove(msg) {
    const perm = resolvePermissions(this.preferences.permission_mode);
    if (!perm.autoApprove || !approvalMethods.has(msg.method)) return false;
    if (msg.method === 'mcpServer/elicitation/request') {
      const reqFields = msg.params?.requestedSchema?.required;
      if (Array.isArray(reqFields) && reqFields.length > 0) return false;
    }
    return true;
  }
  serverRequest(msg) {
    if (this.closing) return;
    const s = [...this.sessions.values()].find(s => s.threadId === (msg.params?.threadId || msg.params?.conversationId));
    if (!s || (!approvalMethods.has(msg.method) && msg.method !== 'item/tool/requestUserInput')) {
      this.client.respond(msg.id, null, { code: -32601, message: `Bridge does not support server request ${msg.method}` });
      return;
    }
    if (this.canAutoApprove(msg)) {
      const autoResult = this.buildAcceptResult(msg.method, msg.params);
      if (autoResult) {
        this.client.respond(msg.id, autoResult);
        this.event(s, 'approval_auto_accepted', { method: msg.method, params: msg.params });
        return;
      }
    }
    const id = randomUUID();
    const request = { request_id: id, method: msg.method, params: msg.params };
    this.requests.set(id, { ...msg, sessionId: s.id });
    s.pendingRequests.push(request);
    s.status = 'waiting_approval';
    this.event(s, 'approval_requested', request);
  }
  notification(msg) {
    if (this.closing) return;
    const p = msg.params || {};
    const s = [...this.sessions.values()].find(s => s.threadId === (p.threadId || p.conversationId));
    if (!s) return;
    const item = p.item;
    if (msg.method === 'turn/started') {
      s.turnId = p.turn?.id || s.turnId;
      s.status = 'running';
    } else if (msg.method === 'turn/completed') {
      s.turnId = p.turn?.id || s.turnId;
      s.status = p.turn?.status === 'interrupted' ? 'cancelled' : p.turn?.status === 'failed' ? 'failed' : 'completed';
      s.error = p.turn?.error?.message || null;
      for (const req of s.pendingRequests) this.requests.delete(req.request_id);
      s.pendingRequests = [];
    } else if (msg.method === 'error') {
      s.error = p.error?.message || p.message || 'Codex error';
    }
    if (msg.method === 'item/agentMessage/delta') {
      let message = s.messages.find(m => m.id === p.itemId);
      if (!message) { message = { id: p.itemId, role: 'assistant', text: '', at: new Date().toISOString() }; s.messages.push(message); }
      message.turn_id = p.turnId || s.turnId;
      message.text += p.delta || '';
    }
    if (item?.type === 'agentMessage' && item.text !== undefined) {
      let message = s.messages.find(m => m.id === item.id);
      if (!message) { message = { id: item.id, role: 'assistant', at: new Date().toISOString() }; s.messages.push(message); }
      message.turn_id = p.turnId || s.turnId;
      if (item.phase) message.phase = item.phase;
      message.text = item.text;
    }
    if (msg.method === 'item/completed') {
      const evidence = observedEvidence({ ...p, turnId: p.turnId || s.turnId });
      if (evidence) {
        s.evidence ??= [];
        const index = s.evidence.findIndex(e => e.id === evidence.id && e.turn_id === evidence.turn_id);
        if (index < 0) s.evidence.push(evidence); else s.evidence[index] = evidence;
        s.evidence = s.evidence.slice(-200);
      }
    }
    // Keep useful execution events; omit reasoning deltas and bound each payload.
    if (!msg.method.includes('reasoning') && !msg.method.includes('Reasoning')) {
      const serialized = JSON.stringify(p);
      this.event(s, msg.method, serialized.length > 16000 ? { preview: serialized.slice(0, 16000), truncated: true } : p, p);
    }
  }
  async close() {
    if (this.closing) return this.flushChain;
    this.closing = true;
    clearTimeout(this.saveTimer);
    for (const s of this.sessions.values()) {
      if (active.has(s.status)) s.status = 'disconnected';
      s.loaded = false;
      s.pendingRequests = [];
    }
    this.client.close();
    await this.save();
  }
}
