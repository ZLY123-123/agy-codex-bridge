export const ACTIVITY_LIMIT = 200;

const rowEvents = new Set(['turn/started', 'turn/completed', 'approval_requested', 'approval_auto_accepted']);
const actions = new Set(['commandExecution', 'fileChange']);
const clip = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : undefined;

function activityData(type, data) {
  const { item, turn, turnId } = data;
  if (['item/started', 'item/completed'].includes(type) && actions.has(item?.type)) {
    const { id, type: kind, status, command, exitCode, aggregatedOutput, changes } = item;
    return { turnId, item: {
      id, type: kind, status, command: clip(command, 3000), exitCode,
      aggregatedOutput: typeof aggregatedOutput === 'string' ? aggregatedOutput.slice(-4000) : undefined,
      outputTruncated: aggregatedOutput?.length > 4000 || undefined,
      changes: changes?.slice(0, 30).map(({ path, kind }) => ({ path: clip(path, 500), kind })),
    } };
  }
  if (!rowEvents.has(type)) return null;
  if (turn) return { turn: { id: turn.id, status: turn.status, error: clip(turn.error?.message, 1000) } };
  const params = data.params;
  return { method: data.method, request_id: data.request_id, params: params && {
    method: params.method, command: clip(params.command, 3000),
    _meta: { tool_name: params._meta?.tool_name },
  } };
}

export function recordActivity(session, type, data, at) {
  const detail = activityData(type, data);
  if (!detail) return;
  const cursor = session.activityCursor + 1;
  const itemId = detail.item?.id;
  const activityId = itemId ? JSON.stringify([detail.turnId, detail.item.type, itemId]) : String(cursor);
  const index = session.activity.findIndex(event => event.activity_id === activityId);
  if (index >= 0) {
    if (type === 'item/started' && session.activity[index].type === 'item/completed') return;
    session.activity.splice(index, 1);
  }
  session.activityCursor = cursor;
  session.activity.push({ cursor, activity_id: activityId, type, data: detail, at });
  if (session.activity.length > ACTIVITY_LIMIT) session.activity.shift();
}

export function loadActivity(session) {
  if (Array.isArray(session.activity)) return;
  session.activity = [];
  session.activityCursor = 0;
  for (const evidence of session.evidence || []) {
    const { id, type, status, command, exit_code: exitCode, output: aggregatedOutput, changes } = evidence;
    recordActivity(session, 'item/completed', {
      turnId: evidence.turn_id, item: { id, type, status, command, exitCode, aggregatedOutput, changes },
    }, null);
  }
  for (const event of session.events || []) recordActivity(session, event.type, event.data, event.at);
}
