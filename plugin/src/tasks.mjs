import { randomUUID } from 'node:crypto';

export function updateBrief(s, brief) {
  s.task ??= { id: randomUUID(), brief_revision: 0, revisions: [] };
  if (JSON.stringify(s.brief) === JSON.stringify(brief) && s.task.brief_revision) return;
  s.brief = structuredClone(brief);
  s.task.brief_revision++;
  s.task.revisions.push({ revision: s.task.brief_revision, brief: s.brief, at: new Date().toISOString() });
}

export function taskState(s) {
  const phase = s.status === 'completed' ? 'completed'
    : ['running', 'starting'].includes(s.status) ? 'executing'
    : s.status === 'waiting_approval' ? 'waiting_input'
    : s.status === 'cancelled' ? 'cancelled' : 'idle';
  return {
    task_id: s.task?.id || null,
    phase,
    brief_revision: s.task?.brief_revision || 0,
  };
}
