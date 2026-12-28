import { deepEqual } from './deepEqual';

/** Native snapshots, independent of foreground results and task_notification edges. */
export interface BackgroundTask {
  taskId: string;
  runId?: string;
  description: string;
  taskType: string;
  status?: 'waiting' | 'running';
  parentTaskId?: string;
  /** agy reports the background transition time. Claude uses first observation. */
  startedAt: number;
}

interface BackgroundSnapshot {
  sessionId: string | null;
  tasks: readonly BackgroundTask[];
}

const EMPTY: BackgroundSnapshot = { sessionId: null, tasks: [] };
const snapshots = { claude: EMPTY, gemini: EMPTY };
const listeners = new Set<() => void>();

export const backgroundTaskKey = (taskId: string, runId?: string) => JSON.stringify([taskId, runId]);

/** A first snapshot can arrive before the session ID is bound in the webview. */
export function getBackgroundSnapshot(provider: string, sessionId: string | null = null): BackgroundSnapshot {
  const snapshot = provider === 'claude' || provider === 'gemini' ? snapshots[provider] : EMPTY;
  return !sessionId || snapshot.sessionId === sessionId ? snapshot : EMPTY;
}

export function subscribeBackgroundTasks(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function replaceSnapshot(provider: keyof typeof snapshots, next: BackgroundSnapshot): boolean {
  if (deepEqual(snapshots[provider], next)) return false;
  snapshots[provider] = next;
  return true;
}

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

export function resetBackgroundTasks(): void {
  const claudeChanged = replaceSnapshot('claude', EMPTY);
  const geminiChanged = replaceSnapshot('gemini', EMPTY);
  if (claudeChanged || geminiChanged) notifyListeners();
}

/** Invalid/stale input cannot clear running work. An empty native task list can. */
export function receiveBackgroundTasks(raw: unknown, currentSessionId: string | null): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const event = raw as Record<string, unknown>;
  if (event.subtype !== 'background_tasks_changed' && event.subtype !== 'gemini_background_tasks_changed') return false;
  const provider = event.subtype === 'gemini_background_tasks_changed' ? 'gemini' : 'claude';
  const snapshot = snapshots[provider];
  if (typeof event.session_id !== 'string' || !event.session_id || !Array.isArray(event.tasks)) return false;
  if (currentSessionId && event.session_id !== currentSessionId) return false;
  const tasks: BackgroundTask[] = [];
  const seen = new Set<string>();
  const startedAt = new Map<string, number>(snapshot.sessionId === event.session_id
    ? snapshot.tasks.map(task => [backgroundTaskKey(task.taskId, task.runId), task.startedAt] as const) : []);
  const now = Date.now();
  for (const value of event.tasks) {
    if (!value || typeof value !== 'object') return false;
    const task = value as Record<string, unknown>;
    if (typeof task.task_id !== 'string' || !task.task_id || typeof task.task_type !== 'string'
        || typeof task.description !== 'string') return false;
    // Native ambient watchers do not keep the chat busy or need a Stop affordance.
    if (task.ambient === true) continue;
    const runId = typeof task.run_id === 'string' ? task.run_id : undefined;
    const key = backgroundTaskKey(task.task_id, runId);
    if (seen.has(key)) continue;
    seen.add(key);
    tasks.push({ taskId: task.task_id, runId, description: task.description, taskType: task.task_type,
      status: provider === 'gemini' ? (task.status === 'waiting' ? 'waiting' : 'running') : undefined,
      parentTaskId: typeof task.parent_task_id === 'string' ? task.parent_task_id : undefined,
      startedAt: provider === 'gemini' && typeof task.started_at === 'number' ? task.started_at : startedAt.get(key) ?? now });
  }
  if (replaceSnapshot(provider, { sessionId: event.session_id, tasks })) notifyListeners();
  return true;
}
