import type { PermissionRequest } from '../components/PermissionDialog';

export function codexPermissionIdentity(key: string, sequence?: number): string {
  return `${key}\u0000${sequence ?? ''}`;
}

function earliestDeadline(a?: number, b?: number): number | undefined {
  const validA = typeof a === 'number' && a > 0 ? a : undefined;
  const validB = typeof b === 'number' && b > 0 ? b : undefined;
  if (validA !== undefined && validB !== undefined) return Math.min(validA, validB);
  return validA ?? validB;
}

// Keep a single web card per Codex interaction key + delivery sequence across page reloads,
// preserving the newer dialog token and the earlier deadline in either arrival order.
export const codexPermissionSupersede = {
  identityKey: (request: PermissionRequest) =>
    request.codexInteractionKey
      ? codexPermissionIdentity(request.codexInteractionKey, request.codexDeliverySequence)
      : null,
  merge: (existing: PermissionRequest, incoming: PermissionRequest): PermissionRequest => {
    const incomingIsOlder = typeof existing.dialogTokenVersion === 'number'
      && (incoming.dialogTokenVersion ?? -1) <= existing.dialogTokenVersion;
    const chosen = incomingIsOlder ? existing : incoming;
    return {
      ...chosen,
      deadlineMs: earliestDeadline(existing.deadlineMs, incoming.deadlineMs),
    };
  },
};
