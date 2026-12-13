import type { SubagentHistoryResponse, SubagentInfo, ToolResultBlock } from '../types';
import type { GetToolResultRawFn } from '../contexts/SubagentContext';

/**
 * Extract concatenated text content from a tool_result block.
 *
 * Shared by useSubagents, AgentGroupBlock, and TaskExecutionBlock so the
 * extraction logic (string vs array content, text-block filtering) stays in
 * one place. Returns undefined when there is no text to show.
 */
export function extractResultText(result?: ToolResultBlock | null): string | undefined {
  if (!result) return undefined;
  if (typeof result.content === 'string') return result.content;
  if (Array.isArray(result.content)) {
    const text = result.content
      .flatMap((item) => (item && typeof item.text === 'string' && item.text ? [item.text] : []))
      .join('\n');
    return text || undefined;
  }
  return undefined;
}

/** Keep structured MCP receipts alongside their text and separate image previews. */
export function extractToolDetailText(result?: ToolResultBlock | null): string {
  const resources = Array.isArray(result?.content)
    ? result.content.filter(block => block && block.type !== 'image' && typeof block.text !== 'string') : [];
  return [extractResultText(result), resources.length ? JSON.stringify(resources, null, 2) : undefined]
    .filter(Boolean).join('\n');
}

/** A spawn receipt names the child; only its later report belongs in the result panel. */
export function extractAgentResultText(result?: ToolResultBlock | null, toolName?: string): string | undefined {
  const text = extractResultText(result);
  if (!text || !text.trim()) return undefined;
  const baseName = toolName?.split('.').at(-1);
  if (baseName === 'spawn_agent') {
    try {
      const value = JSON.parse(text) as Record<string, unknown>;
      const identityKeys = ['task_name', 'taskName', 'agent_id', 'agentId', 'agent_path', 'agentPath'];
      const metadataKeys = [...identityKeys, 'nickname', 'name', 'model', 'reasoning_effort', 'reasoningEffort', 'description'];
      if (value && !Array.isArray(value) && typeof value === 'object'
        && identityKeys.some(key => typeof value[key] === 'string')
        && Object.keys(value).every(key => metadataKeys.includes(key))) return undefined;
    } catch {
      // Plain text and structured reports remain available unchanged.
    }
  }
  if (baseName === 'invoke_subagent') {
    if (/Created the following subagents?\b/i.test(text)) return undefined;
  }
  return text;
}

/** Inline cards and the StatusPanel share the same observed child lifecycle. */
export function resolveSubagentGroupOutcome(states: SubagentInfo[]): { isCompleted: boolean; isError: boolean } | undefined {
  if (states.length === 0) return undefined;
  return { isCompleted: states.every(agent => agent.status === 'completed'),
    isError: states.every(agent => agent.status !== 'running') && states.some(agent => agent.status === 'error') };
}

/** A resumed child owns a new report; its previous completed transcript is not current. */
export function isSubagentHistoryCurrent(history: SubagentHistoryResponse | undefined, nativeTaskId?: string): boolean {
  return !nativeTaskId || history?.nativeTaskId === nativeTaskId;
}

// Claude Code's async-launch ack is a fixed, hard-coded tool_result text. It is
// the only signal we can rely on across versions, because recent versions no longer
// guarantees a task_notification SDK event for background agents — the agent's
// terminal report is delivered solely as a main-session XML (see the ai-bridge
// interception in runtime-lifecycle.js). Matching this text is what keeps the
// card from flipping to "completed" the instant the ack lands.
const ASYNC_LAUNCH_TEXT = /Async agent launched/i;

/**
 * Whether an Agent/Task tool input launches a background (async) subagent.
 *
 * Claude Code triggers async via the `run_in_background: true` input parameter
 * (AgentTool schema), NOT via the tool name. normalizeToolInput preserves the
 * snake_case field via spread for the Agent/Task tools, so both the StatusPanel
 * list (useSubagents, normalized input) and the inline Agent cards
 * (AgentGroupBlock/TaskExecutionBlock, raw block.input) read the same field.
 *
 * Strict === true avoids truthy strings (e.g. "false") flipping the flag. The
 * camelCase `runInBackground` form is also checked as a guard against future
 * normalization changes. Shared by all three call sites so they cannot drift.
 *
 * Beyond the input flag, recent Claude Code also returns an `async_launched`
 * / `remote_launched` / `teammate_spawned` tool-use status and stamps the
 * launch ack with a fixed "Async agent launched" text. Both are accepted as
 * fallbacks so an agent whose input lacks `run_in_background` (e.g. spawned
 * via a different async path) is still recognized and does not get marked
 * completed on the launch ack alone.
 */
export function isAsyncAgentInput(
  input: unknown,
  normalizedToolName?: string,
  result?: ToolResultBlock | null,
  toolUseStatus?: unknown,
): boolean {
  const baseName = normalizedToolName?.split('.').at(-1);
  if (baseName === 'spawn_agent' || baseName === 'invoke_subagent') return true;
  if (!input || typeof input !== 'object') {
    // Even a stripped input still betrays an async launch via its ack text or
    // tool-use status, so do not fall through to "sync" just because input is
    // missing.
    return isAsyncLaunchStatus(toolUseStatus) || isAsyncLaunchText(result);
  }
  const record = input as Record<string, unknown>;
  if (record.run_in_background === true || record.runInBackground === true) return true;
  return isAsyncLaunchStatus(toolUseStatus) || isAsyncLaunchText(result);
}

function isAsyncLaunchText(result?: ToolResultBlock | null): boolean {
  const text = extractResultText(result);
  return !!text && ASYNC_LAUNCH_TEXT.test(text);
}

const ASYNC_LAUNCH_STATUSES = new Set(['async_launched', 'remote_launched', 'teammate_spawned']);

function isAsyncLaunchStatus(status: unknown): boolean {
  return typeof status === 'string' && ASYNC_LAUNCH_STATUSES.has(status);
}

/**
 * Read the `status` field of a tool_result's toolUseResult metadata, returning
 * undefined for any shape that does not carry one. Centralized so the three
 * isAsyncAgentInput call sites extract the same field without drifting.
 */
export function readToolUseStatus(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  const toolUseResult = record.toolUseResult;
  if (!toolUseResult || typeof toolUseResult !== 'object' || Array.isArray(toolUseResult)) {
    return undefined;
  }
  return (toolUseResult as Record<string, unknown>).status;
}

export interface SpawnAgentMeta {
  agentId?: string;
  agentPath?: string;
  description?: string;
  prompt?: string;
  identityLabel?: string;
  nickname?: string;
  model?: string;
  reasoningEffort?: string;
}

function getAgentPathName(agentPath: string | undefined): string | undefined {
  if (!agentPath) return undefined;
  return agentPath.split(/[\\/]+/).filter(Boolean).at(-1);
}

/** Parse Codex spawn_agent launch metadata without conflating task_name with an agent UUID. */
export function parseSpawnAgentMeta(
  input: Record<string, unknown>,
  result?: ToolResultBlock | null,
): SpawnAgentMeta {
  const text = extractResultText(result)?.trim();
  let parsed: Record<string, unknown> | null = null;

  if (text && (text.startsWith('{') || text.startsWith('['))) {
    try {
      const candidate = JSON.parse(text);
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
  }

  const getString = (...values: unknown[]): string | undefined => {
    for (const value of values) {
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return undefined;
  };
  const modelMatch = text?.match(/\(([A-Za-z0-9._:-]+)(?:\s+(low|medium|high|xhigh|max|ultra))?\)/i);
  const agentId = getString(parsed?.agent_id, parsed?.agentId, input.agent_id, input.agentId)
    ?? text?.match(/\b([0-9a-f]{8}-[0-9a-f-]{27})\b/i)?.[1];
  const agentPath = getString(
      parsed?.agent_path,
      parsed?.agentPath,
      parsed?.task_name,
      parsed?.taskName,
      input.agent_path,
      input.agentPath,
      input.task_name,
      input.taskName,
    );
  const inputMessage = getString(input.message);
  const inputDescription = getString(input.description);
  const description = getString(
    parsed?.description,
    inputDescription !== inputMessage ? inputDescription : undefined,
  );
  // Native collab items supply readable task text; wrapper messages may be opaque transport data.
  const prompt = input.native === true && typeof input.prompt === 'string' && input.prompt.trim()
    ? input.prompt : undefined;
  const nickname = getString(parsed?.nickname, parsed?.name, input.nickname);
  const identityLabel = nickname ?? getAgentPathName(agentPath);
  const model = getString(parsed?.model, input.model) ?? modelMatch?.[1];
  const reasoningEffort = getString(
      parsed?.reasoning_effort,
      parsed?.reasoningEffort,
      input.reasoning_effort,
      input.reasoningEffort,
    ) ?? modelMatch?.[2];
  return {
    ...(agentId && { agentId }),
    ...(agentPath && { agentPath }),
    ...(description && { description }),
    ...(prompt && { prompt }),
    ...(identityLabel && { identityLabel }),
    ...(nickname && { nickname }),
    ...(model && { model }),
    ...(reasoningEffort && { reasoningEffort }),
  };
}

export interface InvokeSubagentChild {
  label: string;
  prompt?: string;
}

const CONVERSATION_ID_RE = /(?:conversationId|conversation_id)["']?\s*[:=]\s*["']?([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/gi;

/** Extract all Gemini subagent conversationId UUIDs from a launch receipt string. */
export function extractConversationIds(text?: string): string[] {
  if (!text) return [];
  return [...text.matchAll(CONVERSATION_ID_RE)].map((m) => m[1]);
}

function normalizeInvokeSubagentChild(item: Record<string, unknown> | undefined): InvokeSubagentChild {
  const rawLabel = item?.Role ?? item?.role ?? item?.TypeName ?? item?.typeName;
  const label = typeof rawLabel === 'string' && rawLabel.trim()
    ? rawLabel
    : rawLabel != null ? String(rawLabel) : 'Unknown';
  const prompt = typeof item?.Prompt === 'string'
    ? item.Prompt
    : typeof item?.prompt === 'string'
      ? item.prompt
      : undefined;
  return { label, ...(prompt !== undefined ? { prompt } : {}) };
}

/** Normalize Gemini invoke_subagent children from either Subagents[] or flat { Role, TypeName, Prompt }. */
export function parseInvokeSubagentChildren(
  input?: Record<string, unknown>,
): InvokeSubagentChild[] {
  if (!input || typeof input !== 'object') return [];
  if (Array.isArray(input.Subagents) && input.Subagents.length > 0) {
    return (input.Subagents as Array<Record<string, unknown>>).map(normalizeInvokeSubagentChild);
  }
  if (Array.isArray(input.subagents) && input.subagents.length > 0) {
    return (input.subagents as Array<Record<string, unknown>>).map(normalizeInvokeSubagentChild);
  }
  const hasFlatChildFields = [
    input.Role,
    input.role,
    input.TypeName,
    input.typeName,
    input.Prompt,
    input.prompt,
  ].some((value) => typeof value === 'string' && value.trim().length > 0);
  return hasFlatChildFields ? [normalizeInvokeSubagentChild(input)] : [];
}

export interface GeminiSubagentState {
  conversationId: string;
  state: string;
  role?: string;
}

/** manage_subagents lists each child as one flat JSON object with conversationId and state. */
export function parseGeminiSubagentStates(text: string | undefined): GeminiSubagentState[] {
  if (!text) return [];
  const states: GeminiSubagentState[] = [];
  for (const match of text.matchAll(/\{[^{}]*"conversationId"\s*:\s*"([0-9a-fA-F-]{36})"[^{}]*\}/g)) {
    const body = match[0];
    const state = body.match(/"state"\s*:\s*"([^"]+)"/)?.[1];
    if (!state) continue;
    const role = body.match(/"role"\s*:\s*"([^"]+)"/)?.[1];
    states.push({ conversationId: match[1], state, ...(role ? { role } : {}) });
  }
  return states;
}

/** True only when a full sidechain transcript has been loaded. */
export function hasSubagentTranscript(history?: Pick<SubagentHistoryResponse, 'messages'>): boolean {
  return Array.isArray(history?.messages);
}

/**
 * Identify historical Codex noise created by an invalid spawn_agent call.
 *
 * The check intentionally requires both missing task identity and an explicit
 * argument parse/validation failure. Valid launches that later fail remain
 * visible in the StatusPanel.
 */
export function isSpawnAgentArgumentFailureNoise(
  input: Record<string, unknown>,
  result?: ToolResultBlock | null,
): boolean {
  const hasTaskIdentity = [input.task_name, input.taskName, input.agent_path, input.agentPath]
    .some((value) => typeof value === 'string' && value.trim().length > 0);
  if (hasTaskIdentity) return false;

  const resultText = extractResultText(result)?.trim();
  if (!resultText) return false;

  return /failed to parse function arguments|invalid function arguments|invalid arguments for (?:tool )?spawn_agent/i.test(resultText)
    || /missing (?:required )?(?:field|property)[^\n]*(?:task_name|taskName)/i.test(resultText);
}

/**
 * Per-agent usage metadata the SDK stamps on the tool_result's toolUseResult
 * field (agentId, totalDurationMs, totalTokens, totalToolUseCount). Shared by
 * AgentGroupBlock and TaskExecutionBlock so the field extraction stays single-
 * sourced. Returns an empty object when there is no usable metadata.
 */
export function parseAgentToolMeta(
  getToolResultRaw: GetToolResultRawFn,
  toolUseId?: string,
): { agentId?: string; totalDurationMs?: number; totalTokens?: number; totalToolUseCount?: number } {
  if (!toolUseId) return {};
  const rawMessage = getToolResultRaw(toolUseId);
  const metadata = rawMessage?.toolUseResult;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {};
  const record = metadata as Record<string, unknown>;
  const getString = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
  const getNumber = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
  return {
    agentId: getString(record.agentId),
    totalDurationMs: getNumber(record.totalDurationMs),
    totalTokens: getNumber(record.totalTokens),
    totalToolUseCount: getNumber(record.totalToolUseCount),
  };
}
