import type { TodoItem } from '../types';

export type RawTodoItem = {
  id?: unknown;
  content?: unknown;
  step?: unknown;
  title?: unknown;
  text?: unknown;
  status?: unknown;
  subject?: unknown;
  description?: unknown;
  blockedBy?: unknown;
};

export function normalizeTodoStatus(status: unknown): TodoItem['status'] {
  const value = typeof status === 'string' ? status.trim().toLowerCase() : '';
  if (value === 'completed' || value === 'done') {
    return 'completed';
  }
  if (value === 'in_progress' || value === 'in-progress' || value === 'active' || value === 'running') {
    return 'in_progress';
  }
  // agy's step list marks terminal-but-not-done steps; keeping them distinct
  // stops a failed or skipped step from rendering as a finished one.
  if (value === 'failed' || value === 'skipped') {
    return value;
  }
  return 'pending';
}
