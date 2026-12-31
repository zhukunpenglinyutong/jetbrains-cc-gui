import { useCallback, useRef, useState } from 'react';
import { clearDialogDraft, type DialogDraftKind } from '../utils/dialogStateStorage';

const CLOSED_DIALOG_TOKEN_LIMIT = 256;

interface DialogRequest {
  dialogToken?: string;
}

interface ReplacementPolicy<T> {
  matches: (request: T) => boolean;
  decline: (request: T) => void;
}

interface SupersedePolicy<T> {
  identityKey: (request: T) => string | null;
  merge: (existing: T, incoming: T) => T;
}

function rememberClosedDialog(tokens: Set<string>, token?: string): void {
  if (!token) return;
  tokens.add(token);
  if (tokens.size > CLOSED_DIALOG_TOKEN_LIMIT) {
    tokens.delete(tokens.values().next().value!);
  }
}

/** Each dialog kind owns its active request, pending requests and replay protection. */
export function useDialogQueue<T extends DialogRequest>(
  kind: DialogDraftKind,
  getId: (item: T) => string,
  replacement?: ReplacementPolicy<T>,
  supersede?: SupersedePolicy<T>,
) {
  const [current, setCurrent] = useState<T | null>(null);
  // Bridge callbacks can arrive in the same batch, before React renders the new request.
  const currentRef = useRef<T | null>(null);
  const pendingRef = useRef<T[]>([]);
  const closedTokensRef = useRef(new Set<string>());
  const closedIdentitiesRef = useRef(new Set<string>());

  const open = useCallback((request: T, onAccepted?: () => void) => {
    const closedTokens = closedTokensRef.current;
    if (request.dialogToken && closedTokens.has(request.dialogToken)) return;

    const identity = supersede?.identityKey(request) ?? null;
    if (identity && closedIdentitiesRef.current.has(identity)) {
      rememberClosedDialog(closedTokens, request.dialogToken);
      return;
    }

    const sameRequest = (item: T) => getId(item) === getId(request) && item.dialogToken === request.dialogToken;
    const policy = replacement?.matches(request) ? replacement : undefined;
    if (policy) {
      pendingRef.current = pendingRef.current.filter((item) => {
        if (!policy.matches(item) || sameRequest(item)) return true;
        rememberClosedDialog(closedTokens, item.dialogToken);
        policy.decline(item);
        return false;
      });
    }

    const active = currentRef.current;
    if (active) {
      if (sameRequest(active) || pendingRef.current.some(sameRequest)) return;
      if (identity && supersede) {
        const isActive = supersede.identityKey(active) === identity;
        const index = isActive ? -1 : pendingRef.current.findIndex(item => supersede.identityKey(item) === identity);
        if (isActive || index >= 0) {
          const existing = isActive ? active : pendingRef.current[index];
          const merged = supersede.merge(existing, request);
          const accepted = merged.dialogToken === request.dialogToken;
          rememberClosedDialog(closedTokens, accepted ? existing.dialogToken : request.dialogToken);
          if (isActive) {
            currentRef.current = merged;
            setCurrent(merged);
          } else {
            pendingRef.current[index] = merged;
          }
          if (accepted) onAccepted?.();
          return;
        }
      }
      if (!policy?.matches(active)) {
        // Queue follow-ups so denial or rapid requests cannot overwrite a pending dialog.
        pendingRef.current.push(request);
        onAccepted?.();
        return;
      }
      rememberClosedDialog(closedTokens, active.dialogToken);
      policy.decline(active);
    }

    currentRef.current = request;
    setCurrent(request);
    onAccepted?.();
  }, [getId, replacement, supersede]);

  const reopen = useCallback((request: T, onAccepted?: () => void) => {
    if (request.dialogToken) closedTokensRef.current.delete(request.dialogToken);
    const identity = supersede?.identityKey(request) ?? null;
    if (identity) closedIdentitiesRef.current.delete(identity);
    open(request, onAccepted);
  }, [open, supersede]);

  // A button can still be mounted for the previous request, even on the
  // same channel. Match the rendered object before acting on its token.
  const currentRequest = useCallback((id: string) =>
    current && current === currentRef.current && getId(current) === id ? current : null,
  [current, getId]);

  const close = useCallback(() => {
    // Promote before the next bridge callback. A replay in this same React
    // batch must merge into the queued request, never jump ahead of it.
    let next: T | null = null;
    while (pendingRef.current.length) {
      const candidate = pendingRef.current.shift()!;
      if (candidate.dialogToken && closedTokensRef.current.has(candidate.dialogToken)) continue;
      const identity = supersede?.identityKey(candidate);
      if (identity && closedIdentitiesRef.current.has(identity)) continue;
      next = candidate;
      break;
    }
    currentRef.current = next;
    setCurrent(next);
  }, [supersede]);

  const finish = useCallback(() => {
    // Sending the response can synchronously open a replacement.
    if (current && current === currentRef.current) {
      rememberClosedDialog(closedTokensRef.current, current.dialogToken);
      const identity = supersede?.identityKey(current) ?? null;
      if (identity) rememberClosedDialog(closedIdentitiesRef.current, identity);
      close();
    }
  }, [close, current, supersede]);

  // A resolved Codex interaction retires every token of its exact sequence.
  // Other closes still target an individual token, even when the ID is reused.
  const forceClose = useCallback((targetId: string | null, dialogToken?: string, resolvedIdentity?: string) => {
    const closedTokens = closedTokensRef.current;
    rememberClosedDialog(closedTokens, dialogToken);
    rememberClosedDialog(closedIdentitiesRef.current, resolvedIdentity);
    if (targetId !== null && dialogToken) clearDialogDraft(kind, targetId, dialogToken);
    const matches = (item: T) => resolvedIdentity
      ? supersede?.identityKey(item) === resolvedIdentity
      : targetId === null || (getId(item) === targetId && (!dialogToken || item.dialogToken === dialogToken));
    const discard = (item: T) => {
      rememberClosedDialog(closedTokens, item.dialogToken);
      const identity = supersede?.identityKey(item) ?? null;
      if (identity) rememberClosedDialog(closedIdentitiesRef.current, identity);
      if (targetId === null || !dialogToken || item.dialogToken !== dialogToken) {
        clearDialogDraft(kind, getId(item), item.dialogToken);
      }
    };
    pendingRef.current = pendingRef.current.filter((item) => {
      if (!matches(item)) return true;
      discard(item);
      return false;
    });
    if (currentRef.current && matches(currentRef.current)) {
      discard(currentRef.current);
      // The backend already resolved the request. Never send another rejection.
      close();
    }
  }, [close, getId, kind, supersede]);

  return { isOpen: !!current, current, currentRequest, open, reopen, finish, forceClose };
}

export type DialogQueue<T extends DialogRequest> = ReturnType<typeof useDialogQueue<T>>;
