import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { checkPendingRows, pruneQueuePending } from './queueRecoveryPending';
import { queueRecoveryRequest } from './queueRecoveryBridge';
import type { QueueBackup, QueueRecoveryReply } from './queueRecoveryBridge';
import type { QueuedMessage } from './useMessageQueue';
import type { Attachment } from '../components/ChatInputBox/types';

export interface QueueRecoveryScope {
  provider: string;
  sessionId: string | null;
  transitioning: boolean;
}

interface Binding {
  scope: QueueRecoveryScope;
  owner: string;
  revision: number;
  dispatchRevision: number;
  chain: Promise<unknown>;
  valid: boolean;
  sentAttachments: WeakSet<Attachment>;
  attachmentHashes: WeakMap<Attachment, string>;
}

// Give queued writes a chance to commit before marking the saved row. A silent
// upload must not make dispatch wait for the entire backlog of 30s timeouts.
async function waitForWrites(binding: Binding, writes: Promise<unknown>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        // An unacknowledged removal may already have deleted a blob.
        binding.sentAttachments = new WeakSet();
        resolve();
      }, 750);
    });
    await Promise.race([writes, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** A binding is captured by every write so a late response cannot mutate a replacement chat. */
export function useQueueRecovery(scope?: QueueRecoveryScope) {
  const bindingRef = useRef<Binding | null>(null);
  const previousRef = useRef<Binding | null>(null);
  const lastRef = useRef<Binding | null>(null);
  const [candidates, setCandidates] = useState<QueueBackup[]>([]);
  const [status, setStatus] = useState<'saving' | 'saved' | 'error' | 'unbound'>('unbound');
  const [writeFailed, setWriteFailed] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [retry, setRetry] = useState(0);
  const provider = scope?.provider;
  const sessionId = scope?.sessionId;
  const transitioning = scope?.transitioning;
  const token = useMemo(() => ({}), [provider, sessionId, transitioning, retry]);

  useEffect(pruneQueuePending, []);
  useEffect(() => {
    if (!provider || transitioning) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setCandidates([]);
    setWriteFailed(false);
    setStatus('saving');
    const bind = async () => {
      try {
        const nextScope = { provider, sessionId: sessionId ?? null, transitioning: false };
        const previous = previousRef.current;
        const previousBinding = previous ?? lastRef.current;
        const reusable = previousBinding?.scope.provider === provider
          && (previousBinding.scope.sessionId === nextScope.sessionId || previousBinding.scope.sessionId === null);
        const reply = await queueRecoveryRequest({ action: 'bind', ...nextScope, owner: reusable ? previousBinding.owner : undefined });
        if (cancelled) return;
        if (!reply.owner) throw new Error('INVALID_BINDING');
        bindingRef.current = { scope: nextScope, owner: reply.owner, revision: reply.revision ?? 0, dispatchRevision: 0,
          chain: Promise.resolve(), valid: true, sentAttachments: new WeakSet(), attachmentHashes: new WeakMap() };
        lastRef.current = bindingRef.current;
        setCandidates(checkPendingRows(reply.candidates ?? []));
        setStatus('saved');
        setGeneration(value => value + 1);
      } catch (error: unknown) {
        if (!cancelled) {
          if (error instanceof Error && error.message === 'STALE_BINDING') {
            previousRef.current = null;
            lastRef.current = null;
          }
          setStatus('error');
          timer = setTimeout(() => void bind(), 3000);
        }
      }
    };
    void bind();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      previousRef.current = bindingRef.current?.valid ? bindingRef.current : null;
      if (bindingRef.current) bindingRef.current.valid = false;
      bindingRef.current = null;
    };
  }, [provider, sessionId, transitioning, retry]);

  const renderBinding = bindingRef.current;
  const request = useCallback((
    action: string, items?: QueuedMessage[], sourceOwners?: string[], itemId?: string, requestedIds?: string[],
  ) => {
    const binding = renderBinding;
    if (!binding?.valid) return Promise.reject(new Error('QUEUE_NOT_BOUND'));
    const revision = ++binding.revision;
    setStatus('saving');
    const checkCurrent = () => {
      if (!binding.valid) throw new Error('STALE_BINDING');
      if (revision < binding.dispatchRevision) throw new Error('STALE_REVISION');
    };
    const run = async (): Promise<QueueRecoveryReply> => {
      checkCurrent();
      // Fence writes overtaken by this marker, including uploads still awaiting a hash.
      if (action === 'markDispatch') binding.dispatchRevision = revision;
      const transportItems: unknown[] = [];
      const writesSnapshot = action === 'write' || action === 'restore' || action === 'retryItem';
      const snapshotAttachments = new WeakSet<Attachment>();
      for (const item of writesSnapshot ? items ?? [] : []) {
        const attachments = [];
        for (const attachment of item.attachments ?? []) {
          let blobHash = binding.attachmentHashes.get(attachment);
          if (!blobHash || (!binding.sentAttachments.has(attachment) && !snapshotAttachments.has(attachment))) {
            const uploaded = await queueRecoveryRequest({ action: 'putAttachment', ...binding.scope,
              owner: binding.owner, attachment });
            checkCurrent();
            if (!uploaded.blobHash) throw new Error('INVALID_ATTACHMENT');
            blobHash = uploaded.blobHash;
            binding.attachmentHashes.set(attachment, blobHash);
          }
          snapshotAttachments.add(attachment);
          attachments.push({ id: attachment.id, fileName: attachment.fileName, mediaType: attachment.mediaType, blobHash });
        }
        // A steer can already belong to the live turn when the IDE closes.
        // Keep the row's delivery status (and its failure reason) in the backup:
        // dropping it would turn a settled steer into a fresh queued message
        // that auto-sends again after reopening. Any non-queued row is also
        // recovered as needing explicit review until the user retries it.
        const hasDeliveryStatus = item.status !== undefined && item.status !== 'queued';
        transportItems.push({ ...item, verifyPending: true,
          dispatching: item.dispatching || hasDeliveryStatus || undefined,
          attachments: item.attachments ? attachments : undefined });
      }
      const reply = await queueRecoveryRequest({ action, ...binding.scope, owner: binding.owner,
        revision, items: transportItems, sourceOwners, itemId, requestedIds });
      checkCurrent();
      if ((action === 'restore' || action === 'retryItem' || action === 'list') && !Array.isArray(reply.items)) {
        throw new Error('QUEUE_RESTORE_UNCONFIRMED');
      }
      if (writesSnapshot) {
        // The host may delete a blob once the last committed reference is removed.
        binding.sentAttachments = snapshotAttachments;
      }
      if (reply.candidates) setCandidates(checkPendingRows(reply.candidates));
      return reply;
    };
    const previous = binding.chain.catch(() => {});
    const ready = action === 'markDispatch' ? waitForWrites(binding, previous) : previous;
    const result = ready.then(run).catch((error: unknown) => {
      if (revision >= binding.dispatchRevision) binding.sentAttachments = new WeakSet();
      throw error;
    });
    binding.chain = result;
    return result.then(reply => {
      if (binding.valid && binding.revision === revision && action !== 'markDispatch') {
        if (action === 'write') setWriteFailed(false);
        setStatus('saved');
      }
      return reply;
    }).catch((error: unknown) => {
      if (binding.valid && revision >= binding.dispatchRevision) {
        if (error instanceof Error && error.message === 'STALE_BINDING') {
          binding.valid = false;
          lastRef.current = null;
        }
        if (!binding.valid || binding.revision === revision) {
          if (action === 'write' || action === 'markDispatch') setWriteFailed(true);
          setStatus('error');
        }
      }
      throw error;
    });
  }, [renderBinding]);

  return { enabled: !!scope, token, generation, candidates, status, writeFailed, request, owner: renderBinding?.owner,
    retry: () => setRetry(value => value + 1), ready: !transitioning && bindingRef.current?.valid === true
      && bindingRef.current.scope.sessionId === (sessionId ?? null) && bindingRef.current.scope.provider === provider };
}
