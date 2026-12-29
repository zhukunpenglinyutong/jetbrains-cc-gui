import type { SubagentHistoryResponse, ToolResultBlock } from '../../types';
import { extractResultText } from '../../utils/subagentResult';
import { agyTaskAction, agyTaskId } from '../../utils/toolConstants';

interface ProcessToolCall {
  id: string;
  name: string;
  detail?: string;
  taskAction?: string;
  failed?: boolean;
  output?: string;
}

export interface SubagentProcessModel {
  notes: string[];
  readFiles: string[];
  toolCalls: ProcessToolCall[];
  resultText?: string;
}

export function formatSubagentDuration(
  totalDurationMs?: number,
  units?: { ms?: string; s?: string },
): string | null {
  if (typeof totalDurationMs !== 'number') return null;
  const msLabel = units?.ms ?? 'ms';
  const sLabel = units?.s ?? 's';
  if (totalDurationMs < 1000) return `${totalDurationMs}${msLabel}`;
  return `${(totalDurationMs / 1000).toFixed(1)}${sLabel}`;
}

function getRawContent(message: unknown): unknown[] {
  if (!message || typeof message !== 'object') return [];
  const record = message as Record<string, unknown>;
  const frontendRaw = record.raw && typeof record.raw === 'object'
    ? record.raw as Record<string, unknown>
    : undefined;
  const nestedMessage = record.message && typeof record.message === 'object'
    ? record.message as Record<string, unknown>
    : undefined;
  const content = frontendRaw?.content ?? (frontendRaw?.message as Record<string, unknown> | undefined)?.content
    ?? nestedMessage?.content ?? record.content;
  return Array.isArray(content) ? content : [];
}

function getToolDetail(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const record = input as Record<string, unknown>;
  const filePath = record.file_path ?? record.path;
  if (typeof filePath === 'string') return filePath;
  const command = record.command ?? record.cmd;
  if (typeof command === 'string') return command;
  const pattern = record.pattern;
  if (typeof pattern === 'string') return pattern;
  return undefined;
}

function compactPath(path: string): string {
  const parts = path.split('/').filter(Boolean);
  return parts.length > 4 ? `…/${parts.slice(-4).join('/')}` : path;
}

function pushUnique(list: string[], value: string) {
  if (!list.includes(value)) list.push(value);
}

export function buildSubagentProcessModel(history?: SubagentHistoryResponse): SubagentProcessModel {
  const model: SubagentProcessModel = { notes: [], readFiles: [], toolCalls: [] };
  if (!history?.success || !Array.isArray(history.messages)) return model;
  let lastText: string | undefined;
  let finalAnswer: string | undefined;
  // Pair receipts in the child's own transcript. A later call can reuse an ID.
  const taskCalls = new Map<string, ProcessToolCall>();

  history.messages.forEach((message, messageIndex) => {
    const raw = message && typeof message === 'object' ? message as Record<string, any> : {};
    const nativeTurnId = raw.raw?.codexTurnId ?? raw.codexTurnId;
    const isLatestTurn = !history.latestTurnId || typeof nativeTurnId !== 'string' || nativeTurnId === history.latestTurnId;
    // A previous final_answer must not outrank the current turn's unphased report.
    if (history.completed && raw.type === 'assistant' && isLatestTurn) {
      const text = getRawContent(message).flatMap(block => block && typeof block === 'object'
        && (block as Record<string, unknown>).type === 'text' && typeof (block as Record<string, unknown>).text === 'string'
        ? [(block as { text: string }).text] : []).join('\n').trim();
      if (text) {
        lastText = text;
        if ((raw.raw?.codexPhase ?? raw.codexPhase) === 'final_answer') finalAnswer = text;
      }
    }
    getRawContent(message).forEach((block, blockIndex) => {
      if (!block || typeof block !== 'object') return;
      const item = block as Record<string, any>;
      if (item.type === 'thinking'
        && raw.type === 'assistant'
        && typeof item.thinking === 'string'
        && item.thinking.trim()) {
        // The "thought" section must show the agent's actual reasoning, not
        // its output. A sidechain transcript's assistant messages carry
        // thinking blocks throughout and a single final text block with the
        // terminal report — collecting text here would surface the report in
        // the thought section, duplicating the result section.
        model.notes.push(item.thinking.trim());
        return;
      }
      if (item.type === 'tool_result') {
        const call = taskCalls.get(item.tool_use_id);
        if (call) {
          call.failed = item.is_error === true;
          call.output = extractResultText(item as ToolResultBlock)?.trim();
        }
        return;
      }
      if (item.type !== 'tool_use') return;
      taskCalls.delete(item.id);

      const name = typeof item.name === 'string' ? item.name : 'Tool';
      const action = agyTaskAction(history.provider, name, item.input);
      if (action !== undefined) {
        const call = { id: `${messageIndex}-${blockIndex}`, name: action || name,
          taskAction: action, detail: agyTaskId(item.input) };
        if (typeof item.id === 'string' && item.id) taskCalls.set(item.id, call);
        model.toolCalls.push(call);
        return;
      }
      const detail = getToolDetail(item.input);
      if (name.toLowerCase() === 'read' && detail) {
        pushUnique(model.readFiles, compactPath(detail));
        return;
      }
      model.toolCalls.push({
        id: `${messageIndex}-${blockIndex}`,
        name,
        detail: detail ? compactPath(detail) : undefined,
      });
    });
  });
  const terminal = history.completed || history.status === 'completed' || history.status === 'error';
  if (history.provider === 'gemini' && !terminal) {
    model.toolCalls = model.toolCalls.filter(({ taskAction, failed }) =>
      failed !== undefined || (taskAction !== '' && taskAction !== 'list' && taskAction !== 'status'));
  }
  if (finalAnswer || lastText) model.resultText = finalAnswer ?? lastText;

  return model;
}
