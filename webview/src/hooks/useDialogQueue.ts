import { useCallback, useEffect, useRef, useState } from 'react';
import { clearDialogDraft, type DialogDraftKind } from '../utils/dialogStateStorage';

const CLOSED_DIALOG_TOKEN_LIMIT = 256;

interface DialogRequest {
  dialogToken?: string;
}

interface ReplacementPolicy<T> {
  matches: (request: T) => boolean;
  decline: (request: T) => void;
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
) {
  // A close must trigger promotion even if React batches open(A), enqueue(B)
  // and close(A) into a single render that starts and ends with no dialog.
  const [snapshot, setSnapshot] = useState<{ current: T | null }>({ current: null });
  const { current } = snapshot;
  // Bridge callbacks can arrive in the same batch, before React renders the new request.
  const currentRef = useRef<T | null>(null);
  const pendingRef = useRef<T[]>([]);
  const closedTokensRef = useRef(new Set<string>());

  const open = useCallback((request: T) => {
    const closedTokens = closedTokensRef.current;
    if (request.dialogToken && closedTokens.has(request.dialogToken)) return;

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
      if (sameRequest(active)) return;
      if (!policy?.matches(active)) {
        // Queue follow-ups so denial or rapid requests cannot overwrite a pending dialog.
        if (!pendingRef.current.some(sameRequest)) pendingRef.current.push(request);
        return;
      }
      rememberClosedDialog(closedTokens, active.dialogToken);
      policy.decline(active);
    }

    currentRef.current = request;
    setSnapshot({ current: request });
  }, [getId, replacement]);

  const reopen = useCallback((request: T) => {
    if (request.dialogToken) closedTokensRef.current.delete(request.dialogToken);
    open(request);
  }, [open]);

  // A button can still be mounted for the previous request, even on the
  // same channel. Match the rendered object before acting on its token.
  const currentRequest = useCallback((id: string) =>
    current && current === currentRef.current && getId(current) === id ? current : null,
  [current, getId]);

  const close = useCallback(() => {
    currentRef.current = null;
    setSnapshot({ current: null });
  }, []);

  const finish = useCallback(() => {
    // Sending the response can synchronously open a replacement.
    if (current && current === currentRef.current) {
      rememberClosedDialog(closedTokensRef.current, current.dialogToken);
      close();
    }
  }, [close, current]);

  // Replayed closes must target the exact request. Reused IDs and deadlines cannot identify a generation.
  const forceClose = useCallback((targetId: string | null, dialogToken?: string) => {
    const closedTokens = closedTokensRef.current;
    rememberClosedDialog(closedTokens, dialogToken);
    if (targetId !== null && dialogToken) clearDialogDraft(kind, targetId, dialogToken);
    const matches = (item: T) => targetId === null
      || (getId(item) === targetId && (!dialogToken || item.dialogToken === dialogToken));
    const discard = (item: T) => {
      rememberClosedDialog(closedTokens, item.dialogToken);
      if (targetId === null || !dialogToken) clearDialogDraft(kind, getId(item), item.dialogToken);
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
  }, [close, getId, kind]);

  return { isOpen: !!current, current, currentRequest, snapshot, pendingRef, open, reopen, finish, forceClose };
}

export type DialogQueue<T extends DialogRequest> = ReturnType<typeof useDialogQueue<T>>;

/** Register each queue's effect after Codex delivery recovery has been registered. */
export function useNextDialog<T extends DialogRequest>({ snapshot, pendingRef, open }: DialogQueue<T>) {
  useEffect(() => {
    if (snapshot.current) return;
    const next = pendingRef.current.shift();
    if (next) open(next);
  }, [snapshot, pendingRef, open]);
}
