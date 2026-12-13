import { BRIEF_SCHEMA, buildDelegationPrompt } from './orchestration.mjs';
import { MAX_WAIT_MS } from './config.mjs';
export const UI_URI = 'ui://antigravity-codex/conversation.html';
const str = (description, extra = {}) => ({ type: 'string', minLength: 1, description, ...extra });
const id = str('Bridge conversation ID');
const prompt = str('Only the new instruction. For rework give the failure, expected result and retest.', { maxLength: 100000 });
const revisionFields = Object.fromEntries(Object.entries(BRIEF_SCHEMA.properties).filter(([key]) => key !== 'handoff'));
const requestId = str('Stable retry key', { maxLength: 200 });
const waitMs = { type: 'integer', minimum: 0, maximum: MAX_WAIT_MS };
const serviceTier = { type: 'string', enum: ['standard', 'priority'], description: 'Response speed tier: standard or priority (Fast)' };
const APP_ONLY = { ui: { visibility: ['app'] } };

export const TOOLS = [
  // --- Model-facing core tools (9 lean tools) ---
  {
    name: 'codex_open',
    description: 'Open the Codex Console panel.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: { conversation_id: id },
      required: [],
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: UI_URI, visibility: ['model', 'app'] },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Codex 控制台' },
          { type: 'global', title: 'Codex 控制台' },
        ],
      },
    },
  },
  {
    name: 'codex_delegate',
    description: 'Delegate a concrete coding, bugfix, or verification task to local Codex. Uses Console default model/effort/speed unless overridden.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        cwd: str('Absolute path of the active project workspace.'),
        brief: BRIEF_SCHEMA,
        title: str('Short task title', { maxLength: 160 }),
        model: str('Optional Codex model override'),
        reasoning_effort: str('Optional reasoning effort override', { maxLength: 40 }),
        suggested_reasoning_effort: str('Optional effort suggestion used when the Console enables automatic effort adjustments', { maxLength: 40 }),
        service_tier: serviceTier,
        wait_ms: waitMs,
        sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
        request_id: requestId,
      },
      required: ['brief', 'request_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_send',
    description: 'Continue or steer an existing delegated Codex conversation.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: id, prompt,
        mode: { type: 'string', enum: ['next', 'rework', 'steer'], default: 'next',
          description: 'next for a follow-up, rework for a failed check, steer to correct a running turn' },
        request_id: requestId,
        brief: { type: 'object', additionalProperties: false, properties: revisionFields,
          description: 'Optional patch for changed requirements only. Omitted fields persist. Each supplied list replaces its previous list.' },
        model: str('Optional model override for the next turn'),
        reasoning_effort: str('Optional reasoning effort for the next turn', { maxLength: 40 }),
        service_tier: serviceTier,
        wait_ms: waitMs,
        sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
      },
      required: ['conversation_id', 'prompt', 'request_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_wait',
    description: 'Wait locally for a Codex task to finish or request approval (300s compact default, 540s maximum).',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: id,
        after: { type: 'integer', minimum: 0, default: 0 },
        timeout_ms: waitMs,
        compact: { type: 'boolean', description: 'Use false for raw streaming events.' },
      },
      required: ['conversation_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_result',
    description: 'Read the full output page when the compact report misses a concrete detail.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: id,
        offset: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 24000, default: 12000 },
        report_id: str('report.report_id from page 1 when offset > 0'),
      },
      required: ['conversation_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_respond',
    description: 'Answer a pending Codex approval or question within user authorization.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: id,
        request_id: str('Exact pending request_id'),
        decision: { type: 'string', enum: ['accept', 'decline', 'cancel'] },
        content: { type: 'object', description: 'Optional form payload for accepted MCP elicitation requests', additionalProperties: true },
        answers: {
          type: 'object',
          description: 'For user-input requests: {questionId: {answers: ["answer"]}}',
          additionalProperties: {
            type: 'object',
            properties: { answers: { type: 'array', items: { type: 'string' } } },
            required: ['answers'],
            additionalProperties: false,
          },
        },
      },
      required: ['conversation_id', 'request_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_cancel',
    description: 'Stop the currently running Codex turn (existing edits are kept).',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: { conversation_id: id },
      required: ['conversation_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_recover',
    description: 'Reconnect after a disconnect and inspect the thread state without replay.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: { conversation_id: id },
      required: ['conversation_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_list',
    description: 'Find existing Codex sessions in the current project only.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        cwd: str('Absolute path of the current project workspace.'),
      },
      required: ['cwd'],
      additionalProperties: false,
    },
  },

  // --- Console UI-only tools (hidden from model context) ---
  {
    name: 'codex_console_list',
    description: 'List saved conversations and preferences across projects for the Console.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    _meta: APP_ONLY,
  },
  {
    name: 'codex_read',
    description: 'Read full messages and live execution events for the Console detail view.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: id,
        after: { type: 'integer', minimum: 0, default: 0 },
        activity_only: { type: 'boolean', default: false, description: 'Return deduplicated command, file, turn and approval activity.' },
        compact: { type: 'boolean', default: false },
      },
      required: ['conversation_id'],
      additionalProperties: false,
    },
    _meta: APP_ONLY,
  },
  {
    name: 'codex_models',
    description: 'List live available models, reasoning efforts, and speed tiers from local Codex.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    _meta: APP_ONLY,
  },
  {
    name: 'codex_diagnose',
    description: 'Check the local Codex handshake and ChatGPT authorization without starting a model turn.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    _meta: APP_ONLY,
  },
  {
    name: 'codex_preferences',
    description: 'Read or update persisted default model, reasoning effort, speed tier, and permission mode for delegated tasks.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: ['string', 'null'], description: 'Default Codex model id, or null to follow local Codex config' },
        reasoning_effort: { type: ['string', 'null'], description: 'Default reasoning effort, or null to follow model default' },
        service_tier: { type: ['string', 'null'], enum: ['priority', null], description: 'priority for Fast mode, or null for standard speed' },
        allow_dynamic_effort: { type: 'boolean', description: 'Whether Antigravity may adjust reasoning effort by task complexity' },
        permission_mode: { type: 'string', enum: ['workspace-approval', 'workspace-auto', 'full-access'], description: 'Sandbox and approval mode' },
      },
      required: [],
      additionalProperties: false,
    },
    _meta: APP_ONLY,
  },
];

export function validate(schema, value, at = 'arguments') {
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (value === null && types.includes('null')) {
    if (schema.enum && !schema.enum.includes(null)) throw new Error(`${at} cannot be null`);
    return;
  }
  if (types.includes('object') && !types.includes('string')) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${at} must be an object`);
    for (const key of schema.required || []) if (value[key] === undefined) throw new Error(`${at}.${key} is required`);
    for (const [key, v] of Object.entries(value)) {
      const child = schema.properties?.[key];
      if (child) validate(child, v, `${at}.${key}`);
      else if (schema.additionalProperties === false) throw new Error(`Unknown argument: ${at}.${key}`);
      else if (typeof schema.additionalProperties === 'object') validate(schema.additionalProperties, v, `${at}.${key}`);
    }
  } else if (types.includes('array')) {
    if (!Array.isArray(value)) throw new Error(`${at} must be an array`);
    if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) throw new Error(`${at} has an invalid number of items`);
    value.forEach((v, i) => validate(schema.items, v, `${at}[${i}]`));
  } else if (types.includes('string')) {
    if (typeof value !== 'string' || value.trim().length < (schema.minLength || 0) || value.length > (schema.maxLength || 100000)) throw new Error(`${at} must be a valid string`);
  } else if (types.includes('integer')) {
    if (!Number.isInteger(value) || value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)) throw new Error(`${at} is outside the permitted integer range`);
  } else if (types.includes('boolean')) {
    if (typeof value !== 'boolean') throw new Error(`${at} must be a boolean`);
  }
  if (schema.enum && !schema.enum.includes(value)) throw new Error(`${at} must be one of: ${schema.enum.join(', ')}`);
}

export async function dispatch(manager, name, args = {}) {
  const definition = TOOLS.find(t => t.name === name);
  if (!definition) throw new Error(`Unknown tool: ${name}`);
  validate(definition.inputSchema, args);
  switch (name) {
    case 'codex_open': return manager.open(args);
    case 'codex_delegate': {
      if (!args.brief.goal.trim()) throw new Error('Pass a concrete task goal.');
      const readOnly = args.brief.kind === 'review';
      if (readOnly && args.sandbox && args.sandbox !== 'read-only') throw new Error('Review delegation requires read-only sandbox');
      const { wait_ms, ...task } = args;
      const deadline = Date.now() + (wait_ms ?? 0);
      const cwd = task.cwd ?? (!manager.config.allowAnyRoot && manager.config.roots.length === 1 ? manager.config.roots[0] : null);
      if (!cwd) throw new Error('Pass the active project directory in cwd');
      const started = await manager.start({
        ...task,
        cwd,
        ...(readOnly ? { sandbox: 'read-only' } : {}),
        prompt: buildDelegationPrompt(task.brief),
        title: task.title || task.brief.goal.slice(0, 160),
      });
      return wait_ms ? manager.wait({ conversation_id: started.conversation_id, timeout_ms: Math.max(0, deadline - Date.now()), compact: true }) : started;
    }
    case 'codex_send': {
      if (args.brief?.goal !== undefined && !args.brief.goal.trim()) throw new Error('Pass a concrete task goal.');
      const { wait_ms, ...task } = args;
      const deadline = Date.now() + (wait_ms ?? 0);
      const sent = await manager.send(task);
      return wait_ms && task.mode !== 'steer'
        ? manager.wait({ conversation_id: sent.conversation_id, timeout_ms: Math.max(0, deadline - Date.now()), compact: true }) : sent;
    }
    case 'codex_list': return manager.listProject(args.cwd);
    case 'codex_console_list': return manager.list();
    case 'codex_read': return manager.read(args);
    case 'codex_result': return manager.result(args);
    case 'codex_recover': return manager.recover(args);
    case 'codex_wait': return manager.wait(args);
    case 'codex_cancel': return manager.cancel(args);
    case 'codex_respond': return manager.respond(args);
    case 'codex_models': return manager.listModels();
    case 'codex_preferences': return Object.keys(args).length ? manager.updatePreferences(args) : { preferences: manager.preferences };
    case 'codex_diagnose': {
      const handshake = await manager.startEngine(undefined, true);
      return {
        ok: true,
        codex: handshake,
        allow_any_root: Boolean(manager.config.allowAnyRoot),
        roots: manager.config.roots,
        state_dir: manager.config.stateDir,
        conversations: manager.sessions.size,
        preferences: manager.preferences,
      };
    }
  }
}
