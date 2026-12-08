import { taskState } from './tasks.mjs';
export const WORKFLOW_URI = 'codex://orchestration';
export const WORKFLOW_PROMPT = 'codex_orchestrate';
const text = (description, maxLength) => ({ type: 'string', minLength: 1, maxLength, description });
const list = (description, required = false) => ({ type: 'array', minItems: required ? 1 : 0, maxItems: 12,
  description, items: text('A concrete, task-specific statement', 1000) });

export const BRIEF_SCHEMA = {
  type: 'object', additionalProperties: false,
  description: 'Concrete engineering brief from Antigravity to Codex.',
  properties: {
    kind: { type: 'string', enum: ['implementation', 'bugfix', 'verification', 'review'] },
    user_request: text('User intent in plain language', 16000),
    goal: text('Concrete deliverable or fix', 4000),
    context: text('Relevant files, decisions, and constraints', 12000),
    scope: list('Files or modules to change or verify', true),
    acceptance_criteria: list('Concrete checks or behavior to verify', true),
    constraints: list('Key boundaries'),
    assumptions: list('Assumptions chosen by Antigravity'),
  },
  required: ['user_request', 'goal', 'scope', 'acceptance_criteria'],
};

export const ORCHESTRATOR_INSTRUCTIONS = `Use Codex when /codex mode is active. Antigravity handles thinking, design, research, and user communication; delegate concrete coding, bugfix, and test execution with the active workspace cwd via codex_delegate.`;

export const WORKFLOW_TEXT = `# Antigravity × Codex\n\n${ORCHESTRATOR_INSTRUCTIONS}\n`;

export function buildDelegationPrompt(brief) {
  const section = (heading, value) => value?.length ? `\n## ${heading}\n${Array.isArray(value) ? value.map(x => '- ' + x).join('\n') : value}\n` : '';
  return `Complete the engineering task below directly in the workspace. Inspect the relevant files, make focused edits, and run proportionate checks.
${section('User request', brief.user_request)}${section('Goal', brief.goal)}${section('Context', brief.context)}${section('Scope', brief.scope)}${section('Acceptance criteria', brief.acceptance_criteria)}${section('Constraints', brief.constraints)}${section('Assumptions', brief.assumptions)}
## Reply format
Return a compact JSON object in the user's language with three fields:
- summary: 1-2 direct sentences stating what changed or what was found.
- checks: up to 5 short entries of commands or tests run and their outcomes.
- open_issues: up to 5 concrete failures or blockers ([] if none).
Use this JSON format for follow-up turns in this conversation.`;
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
