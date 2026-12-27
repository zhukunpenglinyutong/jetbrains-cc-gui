/** Streaming, session transitions, history reconciliation and edit receipts. */
interface Window {
  // ============================================================================
  // Streaming Callbacks
  // ============================================================================

  /**
   * Starts streaming. Replay may carry pre-boundary text, thinking and block offsets for delta providers.
   * The optional stream ID lets a replay reuse the reply an ordinary start created on this page.
   */
  onStreamStart?: (
    mode?: string | boolean, replayBaseline?: string | number, replaySequence?: string | number, streamId?: string,
  ) => void;
  __seedStreamingReplay?: (snapshot: import('./types').ClaudeMessage[]) => void;

  /**
   * Content delta callback - called when a content delta is received
   * @param delta The content delta string
   */
  onContentDelta?: (delta: string) => void;

  /**
   * Thinking delta callback - called when a thinking delta is received
   * @param delta The thinking delta string
   */
  onThinkingDelta?: (delta: string) => void;

  /**
   * Block reset callback - fired when a new assistant content block starts
   * within an ongoing stream (e.g., after a tool_use loop iteration). Only
   * render bookkeeping resets here; content buffers stay cumulative so the
   * backend snapshot's per-block routing remains consistent.
   */
  onBlockReset?: () => void;

  /**
   * Compaction boundary callback - fired when a compaction splits the live
   * assistant transcript. Deltas before it close the previous assistant row;
   * deltas after it begin a new row following the compaction rows.
   */
  onCompactionBoundary?: () => void;

  /**
   * Stream ends carry the ID from onStreamStart, or '0' for a failed startup.
   * Older hosts, synchronous stops and local watchdogs can omit the ID.
   */
  onStreamEnd?: (sequence?: string | number, streamId?: string) => void;

  /**
   * Streaming heartbeat callback - lightweight signal from backend during
   * tool execution phases to prevent the stall watchdog from falsely triggering.
   */
  onStreamingHeartbeat?: () => void;

  /**
   * Permission denied callback - called when permission is denied.
   * Marks incomplete tool calls as "interrupted".
   */
  onPermissionDenied?: () => void;

  /**
   * Set of denied tool call IDs.
   * Used by tool blocks to determine which tool calls had their permission denied by the user.
   */
  __deniedToolIds?: Set<string>;

  /**
   * Session transition suppression flag.
   * Set to true during new session creation to prevent stale callbacks from writing old messages via updateMessages.
   */
  __sessionTransitioning?: boolean;

  /**
   * Session transition token (debug/logging only).
   * Regenerated for each logical transition so callbacks can identify the active transition
   * generation in logs. NOT used for guard logic — the boolean __sessionTransitioning flag
   * is the actual guard.
   */
  __sessionTransitionToken?: string | null;

  /**
   * Latest history/session snapshot received while `__sessionTransitioning` was true.
   * Applied when the transition ends (historyLoadComplete / setSessionId) so Grok (and
   * other providers) do not lose the transcript if updateMessages races the guard.
   */
  __deferredTransitionUpdateMessages?: { json: string; sequence: number | null } | null;

  /** Stash an updateMessages payload for post-transition flush. */
  __stashDeferredTransitionUpdateMessages?: (json: string, sequence?: number | null) => void;

  /** Apply and clear `__deferredTransitionUpdateMessages` after the guard is released. */
  __flushDeferredTransitionUpdateMessages?: () => void;

  /** Clear inter-turn grouping when the transcript resets or a foreground turn takes over. */
  __resetActiveInterTurnId?: () => void;

  /**
   * Resets all transient UI state (loading, streaming, toasts, refs) in one shot.
   * Called by beginSessionTransition (useSessionManagement) to synchronously
   * clear both React state AND internal refs before starting a new session.
   */
  __resetTransientUiState?: () => void;

  /**
   * Timestamp of the last streaming activity (content/thinking delta or message update).
   * Used by the stream stall watchdog to detect when the backend→frontend bridge is broken.
   */
  __lastStreamActivityAt?: number;

  /**
   * The __turnId of the most recently ended streaming turn.
   * Used by mergeConsecutiveAssistantMessages to distinguish recently-ended
   * streaming messages from true history messages and prevent incorrect merging.
   * Cleared after 5 seconds or when a new turn starts.
   * @default undefined (no recently ended turn)
   */
  __lastStreamEndedTurnId?: number;

  /**
   * Timestamp when the last streaming turn ended (via onStreamEnd).
   * Used with __lastStreamEndedTurnId to implement a time-based cleanup.
   * @default undefined (no stream end recorded)
   */
   __lastStreamEndedAt?: number;

   /**
    * Turn ID for which onStreamEnd has already been processed.
    * Used as an idempotency guard: when dual-path delivery sends onStreamEnd
    * twice (primary via flush callback + fallback via Alarm), only the first
    * arrival takes effect; the second is a no-op.
    * Cleared in onStreamStart to allow the next turn.
    * @default undefined (no processed turn)
    */
   __streamEndProcessedTurnId?: number;

  /** Last completion announced to the tab. Unnumbered stops use sequence zero. */
  __tabCompletion?: { sequence: number; streamed: boolean };

   /**
   * Timestamp when the current streaming turn started.
   * Used to calculate durationMs on the assistant message when the stream ends.
   */
  __turnStartedAt?: number;

  /**
   * Interval handle for the stream stall watchdog.
   * Stored on window so re-registration of streaming callbacks clears the previous interval.
   */
  __stallWatchdogInterval?: ReturnType<typeof setInterval> | null;

  /**
   * Pending timer handle and JSON for deferred updateMessages processing during
   * streaming. Stored on window so re-registration of message callbacks cancels
   * stale timers.
   */
  __pendingUpdateTimer?: number | null;
  __pendingUpdateJson?: string | null;
  __pendingUpdateSequence?: number | null;
  /** Deltas arrived while a structural snapshot was pending; rendering resumes after it applies. */
  __streamingDeltaRenderDeferred?: boolean;
  /** Re-schedule deferred delta rendering once the pending snapshot has been applied. */
  __flushDeferredStreamingRenders?: () => void;
  __minAcceptedUpdateSequence?: number;
  /** Positive sequence already seen before the current live turn started. */
  __previousTurnSequence?: number;
  /** Number of paged history messages prepended ahead of the backend session snapshot. */
  __prependedHistoryMessageCount?: number;
  /** Backend index represented by the first non-prepended message; zero means its full prefix is present. */
  __messageBaseIndex?: number;
  /** Cancel the pending deferred updateMessages (set by messageCallbacks, called by stream lifecycle guards). */
    __cancelPendingUpdateMessages?: () => void;
    /** Commit the complete transcript before a stream boundary can discard buffered text. */
    __flushPendingUpdateMessages?: () => void;

  /**
   * Rewind result callback - returns the result of a rewind operation
   */
  onRewindResult?: (json: string) => void;

  /**
   * A row undo echoes requestId. A native Diff rejection carries its frozen review origin.
   * Replies without either (pre-requestId bridges) are matched by filePath.
   */
  onUndoFileResult?: (json: string) => void;

  /**
   * A batch undo echoes requestId and reports successfulFiles on partial failure.
   * A legacy reply without requestId settles the pending batch when it reports an outcome.
   */
  onUndoAllFileResult?: (json: string) => void;

  /**
   * Handle remove file from edits list - removes a file from the edits list (called when the user fully reverts changes in the diff view)
   */
  handleRemoveFileFromEdits?: (json: string) => void;

  /**
   * Handle interactive diff result - processes the result of an interactive diff action (Apply/Reject)
   * @param json JSON string containing { filePath, action, error?, sessionId?, provider?, ledgerKeys? }
   *   `sessionId`/`provider`/`ledgerKeys` are the origin of the reviewed operations; their
   *   presence routes the receipt to the per-session review checkpoint instead of this session.
   */
  handleDiffResult?: (json: string) => void;
}
