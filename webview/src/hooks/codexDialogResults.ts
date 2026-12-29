import type { AskUserQuestionRequest } from '../components/AskUserQuestionDialog';
import type { PermissionRequest } from '../components/PermissionDialog';
import { CODEX_EMPTY_FORM_ALLOW_LABEL, CODEX_EMPTY_FORM_QUESTION_ID } from './codexElicitation';

/** Convert the UI answer map to Codex's native requestUserInput union. */
export function buildCodexUserInputAnswers(
  answers: Record<string, string | string[]>,
): Record<string, { answers: string[] }> {
  return Object.fromEntries(Object.entries(answers).map(([questionId, answer]) => [
    questionId,
    { answers: Array.isArray(answer) ? answer.map(String) : [String(answer)] },
  ]));
}

/**
 * Read the native permissions profile that `buildCodexPermissionApprovalResult`
 * submits when approved. Shared by the dialog, receipt, and submission helper so
 * displayed scopes match submitted grants without broadening to unrelated fields
 * such as `additionalPermissions`.
 */
export function readCodexApprovalPermissions(
  inputs: Record<string, unknown> | undefined,
): Record<string, unknown> | null {
  const source = inputs?.permissions ?? inputs?.requestedPermissions ?? inputs?.requested_permissions;
  return source && typeof source === 'object' && !Array.isArray(source)
    ? { ...(source as Record<string, unknown>) }
    : null;
}

/** Build the native permissions profile response without converting it to a boolean decision. */
export function buildCodexPermissionApprovalResult(
  inputs: Record<string, unknown> | undefined,
  scope: 'turn' | 'session',
): { permissions: Record<string, unknown>; scope: 'turn' | 'session' } {
  const permissions = readCodexApprovalPermissions(inputs) ?? {};
  return { permissions, scope };
}

/** Build the structured content required by the MCP elicitation response union. */
export function buildCodexElicitationContent(
  answers: Record<string, string | string[]>,
  requestedSchema?: Record<string, unknown>,
): Record<string, unknown> {
  const properties = requestedSchema?.properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
    return { ...answers };
  }
  const result: Record<string, unknown> = Object.create(null);
  for (const [name, answer] of Object.entries(answers)) {
    const schema = (properties as Record<string, unknown>)[name];
    const type = schema && typeof schema === 'object' && !Array.isArray(schema)
      ? (schema as Record<string, unknown>).type
      : undefined;
    if (type === 'array') {
      result[name] = Array.isArray(answer) ? answer.map(String) : [String(answer)];
    } else {
      const value = Array.isArray(answer) ? answer[0] : answer;
      if (type === 'boolean' && (value === 'true' || value === 'false')) {
        result[name] = value === 'true';
      } else if ((type === 'number' || type === 'integer') && value !== undefined
          && value !== '' && Number.isFinite(Number(value))) {
        result[name] = Number(value);
      } else {
        result[name] = value ?? '';
      }
    }
  }
  return result;
}

export type PermissionDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel';

export function buildCodexPermissionResult(current: PermissionRequest, decision: PermissionDecision) {
  if (current.codexMethod !== 'item/permissions/requestApproval') return { decision };
  const grant = decision === 'accept' || decision === 'acceptForSession';
  return buildCodexPermissionApprovalResult(
    grant ? current.inputs : {},
    decision === 'acceptForSession' ? 'session' : 'turn',
  );
}

export function buildCodexQuestionResult(
  current: AskUserQuestionRequest,
  answers: Record<string, string | string[]>,
): Record<string, unknown> {
  if (current.codexMethod !== 'mcpServer/elicitation/request') {
    return { answers: buildCodexUserInputAnswers(answers) };
  }
  const elicitation = current.codexElicitation;
  if (elicitation?.mode === 'form' && CODEX_EMPTY_FORM_QUESTION_ID in answers) {
    const choice = answers[CODEX_EMPTY_FORM_QUESTION_ID];
    const allowed = (Array.isArray(choice) ? choice[0] : choice) === CODEX_EMPTY_FORM_ALLOW_LABEL;
    // Anything but an explicit Allow (including free text) is a denial.
    // Do not echo _meta. Codex reads a string persist field in the reply as "remember
    // for the session" (tool calls) or "never suggest again" (tool suggestions).
    return allowed
      ? { action: 'accept', content: {} }
      : { action: 'decline', content: null };
  }
  const result: Record<string, unknown> = {
    action: elicitation?.mode === 'userVerification'
      && (Array.isArray(answers.__codex_user_verification__)
        ? answers.__codex_user_verification__[0]
        : answers.__codex_user_verification__) !== 'Confirm'
      ? 'cancel'
      : 'accept',
    content: elicitation?.mode === 'form'
      ? buildCodexElicitationContent(answers, elicitation.requestedSchema)
      : null,
  };
  if (elicitation?.meta !== undefined) result._meta = elicitation.meta;
  return result;
}

export function buildCodexQuestionCancellation(current: AskUserQuestionRequest): Record<string, unknown> {
  if (current.codexMethod !== 'mcpServer/elicitation/request') return { answers: {} };
  const result: Record<string, unknown> = { action: 'cancel', content: null };
  if (current.codexElicitation?.meta !== undefined) result._meta = current.codexElicitation.meta;
  return result;
}
