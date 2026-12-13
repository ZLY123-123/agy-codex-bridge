import { taskState } from './tasks.mjs';
export const WORKFLOW_URI = 'codex://orchestration';
export const WORKFLOW_PROMPT = 'codex_orchestrate';
const text = (description, maxLength) => ({ type: 'string', minLength: 1, maxLength, description });
const list = description => ({ type: 'array', minItems: 0, maxItems: 12,
  description, items: text('A concrete, task-specific statement', 1000) });

export const BRIEF_SCHEMA = {
  type: 'object', additionalProperties: false,
  description: 'New Codex thread. Give the goal once in the user’s language. Include all decisions, constraints and checks that affect execution. Omit redundant fields.',
  properties: {
    kind: { type: 'string', enum: ['implementation', 'bugfix', 'verification', 'review'] },
    goal: text('Concrete deliverable. Sufficient alone for a simple task.', 4000),
    user_request: text('Original wording only when it adds requirements beyond the goal', 16000),
    context: text('Essential facts missing from the workspace: prior findings, baselines, version relationships, known pitfalls and why decisions were made', 12000),
    plan: list('Agreed implementation steps in execution order'),
    scope: list('Key entry points, target versions and files to change'),
    acceptance_criteria: list('Observable results, exact metrics and checks'),
    constraints: list('Hard boundaries, protected assets and environment requirements'),
    assumptions: list('Hypotheses to verify separately from established facts'),
    handoff: {
      type: 'object', additionalProperties: false, required: ['completed', 'remaining'],
      description: 'For a replacement thread only. Supply a self-contained brief and verified progress.',
      properties: {
        completed: text('Last confirmed state and evidence, including relevant artifact paths', 4000),
        uncertain: text('Interrupted actions or outputs to inspect before repeating work', 4000),
        remaining: text('Work and checks still outstanding', 4000),
      },
    },
  },
  required: ['goal'],
};

export const ORCHESTRATOR_INSTRUCTIONS = `In /codex mode Antigravity owns research, decisions, writing and user communication. Delegate concrete engineering via codex_delegate with active cwd. A new thread needs a self-contained goal, relevant facts, agreed plan, constraints and checks. State each once in the user's language. Use codex_send for changes only. For rework give observed vs expected behavior. After disconnect inspect codex_recover first. Include progress and remaining work in a replacement thread. Verify Codex evidence and give your own conclusion.`;

export const WORKFLOW_TEXT = `# Antigravity × Codex\n\n${ORCHESTRATOR_INSTRUCTIONS}\n`;

// App Server applies outputSchema to one turn. Keep reports factual even on
// follow-ups where the user's instruction is the entire input.
export const REPORT_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['summary', 'checks', 'open_issues'],
  properties: {
    summary: { type: 'string', description: 'State the change or observed finding directly in 1–2 sentences in the user’s language.' },
    checks: { type: 'array', items: { type: 'string' }, description: 'Up to 5 checks actually run with measured outcomes or exit codes. Empty if none.' },
    open_issues: { type: 'array', items: { type: 'string' }, description: 'Up to 5 actual errors, blockers or outstanding required checks. Empty if resolved.' },
  },
};

const fields = {
  goal: 'Goal', user_request: 'User requirements', context: 'Background', scope: 'Scope',
  plan: 'Agreed steps', constraints: 'Constraints', assumptions: 'Hypotheses to verify',
  acceptance_criteria: 'Acceptance checks',
};
const section = (name, value) => '## ' + name + '\n' +
  (Array.isArray(value) ? value.map(x => '- ' + x).join('\n') : value);

export function buildDelegationPrompt(brief) {
  const parts = [{
    review: 'Review only. Cite concrete defects and supporting evidence.',
    verification: 'Run the specified checks and record actual outcomes.',
    bugfix: 'Reproduce the failure, fix its cause and run regression checks.',
  }[brief.kind] ?? 'Implement the agreed task in the workspace and verify the result.'];
  const seen = new Set();
  for (const [key, label] of Object.entries(fields)) {
    const value = brief[key];
    if (!value?.length) continue;
    // Preserve case, numbers, code, ordered steps and distinct constraints verbatim.
    if (Array.isArray(value)) {
      parts.push(section(label, key === 'plan' ? value : [...new Set(value)]));
    } else if (!seen.has(value.trim())) {
      parts.push(section(label, value));
      seen.add(value.trim());
    }
  }
  if (brief.handoff) {
    const { completed, uncertain, remaining } = brief.handoff;
    parts.push(section('Confirmed progress', completed));
    if (uncertain) parts.push(section('Unconfirmed', uncertain));
    parts.push(section('Remaining work', remaining), 'Check current artifacts before repeating any prior action.');
  }
  parts.push('Return only observed changes, checks and concrete blockers as JSON (summary, checks, open_issues). Antigravity handles decisions and the user-facing explanation.');
  return parts.join('\n\n');
}

// Apply the patch to persisted state separately. The original request stays
// intact for idempotency checks even when a retry arrives after the revision.
export function buildFollowUpPrompt(previous, { prompt, brief, mode }) {
  const parts = [mode === 'rework' ? section('Rework and recheck the reported failure', prompt) : prompt];
  for (const [key, label] of Object.entries({ kind: 'Task type', ...fields })) {
    const next = brief?.[key];
    const before = previous?.[key];
    if (next === undefined || JSON.stringify(next) === JSON.stringify(before)) continue;
    if (Array.isArray(next) && before?.length && before.every((v, i) => next[i] === v)) {
      parts.push(section('Additional ' + label, next.slice(before.length)));
    } else if (next !== prompt) {
      parts.push(section('Updated ' + label, next.length ? next : '(cleared)'));
    }
  }
  return parts.join('\n\n');
}

export function coordinationState(session) {
  const task = taskState(session);
  const nextAction = {
    idle: 'send', starting: 'wait', running: 'wait', waiting_approval: 'resolve_request',
    completed: 'inspect_result', failed: 'inspect_failure', cancelled: 'report_interruption',
    disconnected: 'recover', unknown: 'recover',
  }[session.status] || 'inspect_state';
  return { ...task, next_action: nextAction };
}
