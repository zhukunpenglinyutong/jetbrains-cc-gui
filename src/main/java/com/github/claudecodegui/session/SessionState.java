package com.github.claudecodegui.session;


import com.github.claudecodegui.util.PlatformUtils;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;

/**
 * Session state management.
 * Maintains all state information for a conversation session.
 */
public class SessionState {

    public static final String DEFAULT_CLAUDE_MODEL_ID = "claude-sonnet-5-5";

    /**
     * Canonical whitelist of valid permission modes.
     * Shared across SessionHandler (payload validation) and ClaudeSession (mode resolution).
     */
    public static final Set<String> VALID_PERMISSION_MODES;
    static {
        Set<String> modes = new HashSet<>();
        modes.add("default");
        modes.add("plan");
        modes.add("acceptEdits");
        modes.add("autoEdit");
        modes.add("auto");
        modes.add("bypassPermissions");
        // omp model-role modes (`omp --model smol|slow`); only offered by the
        // webview for the omp provider, but validated here so set_mode accepts them.
        modes.add("smol");
        modes.add("slow");
        // gemini sandbox posture (`agy --sandbox`); only offered by the webview
        // for the gemini provider, but validated here so set_mode accepts it.
        modes.add("sandbox");
        VALID_PERMISSION_MODES = Collections.unmodifiableSet(modes);
    }

    /**
     * Check whether the given mode string is a recognized permission mode.
     */
    public static boolean isValidPermissionMode(String mode) {
        return mode != null && VALID_PERMISSION_MODES.contains(mode.trim());
    }

    /**
     * Union of native effort levels; provider dispatch keeps Codex-only ultra out of Claude.
     */
    public static final Set<String> VALID_REASONING_EFFORTS;
    static {
        Set<String> efforts = new HashSet<>();
        efforts.add("low");
        efforts.add("medium");
        efforts.add("high");
        efforts.add("xhigh");
        efforts.add("max");
        efforts.add("ultra");
        VALID_REASONING_EFFORTS = Collections.unmodifiableSet(efforts);
    }

    /**
     * Check whether the given reasoning effort string is recognized.
     */
    public static boolean isValidReasoningEffort(String effort) {
        return effort != null && VALID_REASONING_EFFORTS.contains(effort.trim());
    }

    /**
     * Check whether the given DSH agent preset id is recognized.
     */
    public static boolean isValidDshPreset(String preset) {
        if (preset == null) {
            return false;
        }
        String normalized = preset.trim();
        // Keep aligned with DSH_PRESET_IDS in ai-bridge/services/dsh/preset-overlay.js
        // (router-standard ships with the dsh-routing-suite user presets).
        return normalized.isEmpty()
                || Set.of("standard", "code", "minimal", "cordis", "router-standard").contains(normalized)
                || discoverUserDshPresetIds().contains(normalized);
    }

    /**
     * OMP tool-approval modes the plugin may pass as {@code omp --approval-mode}.
     */
    public static final Set<String> OMP_APPROVAL_MODES = Set.of("always-ask", "write", "yolo");

    /**
     * Normalize a requested OMP approval mode. Anything unrecognized becomes the
     * empty string, which means "pass no flag": OMP's own {@code tools.approvalMode}
     * setting decides.
     */
    public static String normalizeOmpApprovalMode(String mode) {
        if (mode == null) {
            return "";
        }
        String normalized = mode.trim();
        return OMP_APPROVAL_MODES.contains(normalized) ? normalized : "";
    }

    public static List<String> discoverUserDshPresetIds() {
        List<String> ids = new ArrayList<>();
        String dshHome = System.getenv("DSH_HOME");
        java.nio.file.Path dshRoot = dshHome != null && !dshHome.trim().isEmpty()
                ? java.nio.file.Paths.get(dshHome.trim())
                : java.nio.file.Paths.get(PlatformUtils.getHomeDirectory(), ".dsh");
        java.nio.file.Path root = dshRoot.resolve(".agent-presets");
        try (java.nio.file.DirectoryStream<java.nio.file.Path> stream =
                     java.nio.file.Files.newDirectoryStream(root)) {
            for (java.nio.file.Path entry : stream) {
                if (java.nio.file.Files.isDirectory(entry)
                        && java.nio.file.Files.isRegularFile(entry.resolve("agent.cordis.yml"))) {
                    ids.add(entry.getFileName().toString());
                }
            }
        } catch (Exception ignored) {
        }
        java.util.Collections.sort(ids);
        return ids;
    }

    // Session identifiers
    private volatile String sessionId;
    private volatile String channelId;
    private volatile String runtimeSessionEpoch = UUID.randomUUID().toString();

    // State callbacks and history loads also run on provider and worker threads.
    private volatile boolean busy = false;
    private volatile boolean loading = false;
    private volatile String error = null;
    // Claims and releases share messageStateLock with history application.
    private volatile Object loadingOwner;
    private volatile Object turnOwner = new Object();
    private volatile Runnable executionChangeListener;
    private volatile SessionExecutionState executionState = new SessionExecutionState(this::notifyExecutionChanged);

    /**
     * The owning chat window installs this listener and clears it on session replacement or disposal.
     * Each window creates its own session and state. Detaching a tab moves the same window.
     * If windows ever share a state, each delegate will need an independent subscription.
     */
    public void setExecutionChangeListener(Runnable listener) {
        executionChangeListener = listener;
    }

    private void notifyExecutionChanged() {
        Runnable listener = executionChangeListener;
        if (listener != null) {
            listener.run();
        }
    }


    // Message history is also updated by daemon reader and history-loader threads.
    // Every message callback and history replacement takes this lock so a transport
    // snapshot never traverses a list or raw tree while another thread is changing it.
    private final Object messageStateLock = new Object();
    private final List<ClaudeSession.Message> messages = new ArrayList<>();
    private Runnable messageMaterializer = () -> { };

    void setMessageMaterializer(Runnable materializer) {
        synchronized (messageStateLock) {
            messageMaterializer.run();
            messageMaterializer = materializer;
        }
    }

    // Session metadata — cwd is also written from the daemon event thread
    // (thread/settings/updated) while send() reads it on another thread, so
    // volatile is required; there is no happens-before between those threads.
    private volatile String summary = null;
    private String displayedTitle;
    private String turnPromptSummary;
    private long lastModifiedTime = System.currentTimeMillis();
    private volatile String cwd = null;
    private volatile boolean codexCwdExplicit;

    /** Records a user directory change separately from a restored native directory. */
    public void setCodexCwdExplicit(boolean explicit) {
        this.codexCwdExplicit = explicit;
    }

    /** Returns whether the current Codex thread has an explicit directory override. */
    public boolean isCodexCwdExplicit() {
        return this.codexCwdExplicit;
    }

    // Configuration fields below are volatile because set_mode / set_model / set_provider
    // and send_message may execute on different async handler threads with no other
    // happens-before guarantee between them.
    // Default to "default" (prompt on each tool call). "bypassPermissions" must be an
    // explicit, informed opt-in — see security remediation A: shipping bypass as the
    // out-of-the-box default removed the only confirmation gate for AI-issued commands.
    private volatile String permissionMode = "default";
    private volatile String model = DEFAULT_CLAUDE_MODEL_ID;
    private volatile String provider = "claude";
    // Reasoning effort (thinking depth). Null means "do not override SDK/settings".
    private volatile String reasoningEffort = null;
    // Claude's native workflow mode is independent of reasoning effort.
    private volatile boolean claudeUltracode = false;
    // Null identifies tabs saved before the independent switch existed and allows legacy migration.
    private volatile Boolean geminiSandbox;
    // Codex service tier: null = use Codex defaults, "fast" = Codex /fast.
    private volatile String codexServiceTier = null;
    private volatile String dshPreset = "";
    // OMP --approval-mode override; "" = follow OMP's own tools.approvalMode.
    private volatile String ompApprovalMode = "";

    // Slash commands — volatile for cross-thread visibility (same reason as permissionMode/model/provider)
    private volatile List<String> slashCommands = new ArrayList<>();

    // PSI context collection toggle
    private boolean psiContextEnabled = true;

    // Getters
    private final java.util.Map<String, String> supplierIds = new java.util.HashMap<>();
    private boolean explicitCodexSupplier;
    private String turnSupplierId;
    private String turnSupplierProvider;

    public String getSupplierId(String engine) {
        synchronized (messageStateLock) {
            return supplierIds.get(engine);
        }
    }

    public boolean hasExplicitCodexSupplier() {
        synchronized (messageStateLock) {
            return explicitCodexSupplier;
        }
    }

    public void setSupplierId(String engine, String supplierId) {
        setSupplierId(engine, supplierId, true);
    }

    public void setSupplierId(String engine, String supplierId, boolean explicit) {
        synchronized (messageStateLock) {
            if ("codex".equals(engine)) {
                explicitCodexSupplier = explicit && supplierId != null && !supplierId.isBlank();
            }
            if (supplierId == null || supplierId.isBlank()) {
                supplierIds.remove(engine);
            } else {
                supplierIds.put(engine, supplierId);
            }
        }
    }

    /** Freeze routing before launch; changing the selection cannot redirect active controls. */
    public void captureTurnSupplier() {
        synchronized (messageStateLock) {
            turnSupplierProvider = provider;
            turnSupplierId = supplierIds.get(provider);
        }
    }

    public String getRuntimeSupplierId(String engine) {
        synchronized (messageStateLock) {
            return (busy || executionState.hasLiveTurn()) && java.util.Objects.equals(engine, turnSupplierProvider)
                    ? turnSupplierId : supplierIds.get(engine);
        }
    }

    public String getSessionId() {
        return sessionId;
    }

    public String getChannelId() {
        return channelId;
    }

    public boolean isBusy() {
        return busy;
    }

    /** Starts a send before any previous provider process has finished shutting down. */
    public Object beginTurn() {
        return this.beginTurn(null);
    }

    Object beginTurn(String promptSummary) {
        synchronized (this.messageStateLock) {
            this.captureTurnSupplier();
            // Preserve an unfinished predecessor as a detached source, without changing cancellation policy.
            if (this.executionState.hasLiveTurn()) {
                this.rebindExecution();
            }
            this.turnPromptSummary = promptSummary;
            this.turnOwner = new Object();
            this.busy = true;
            this.loading = true;
            this.loadingOwner = null;
            this.error = null;
            this.executionState.beginTurn();
            return this.turnOwner;
        }
    }

    public Object getTurnOwner() {
        return turnOwner;
    }

    public boolean isCurrentTurn(Object owner) {
        return turnOwner == owner;
    }

    public SessionExecutionState getExecutionState() {
        return executionState;
    }

    public SessionExecutionState.Snapshot getExecutionSnapshot() {
        return executionState.snapshot();
    }

    public SessionExecutionState.Turn executionTurnForOwner(Object owner) {
        synchronized (messageStateLock) {
            return isCurrentTurn(owner) ? executionState.currentTurn() : null;
        }
    }

    public SessionExecutionOwnership executionOwnershipForOwner(Object owner) {
        synchronized (messageStateLock) {
            SessionExecutionState.Turn turn = executionTurnForOwner(owner);
            return turn == null ? null : new SessionExecutionOwnership(executionState, turn);
        }
    }

    public SessionExecutionOwnership currentExecutionOwnership() {
        synchronized (messageStateLock) {
            return executionOwnershipForOwner(turnOwner);
        }
    }

    public boolean isLoading() {
        return loading;
    }

    public String getError() {
        return error;
    }

    /**
     * Return a shallow list copy for ordinary read-only consumers.
     *
     * <p>Use {@code getMessagesSnapshot()} when the list is crossing an asynchronous
     * boundary. Provider callbacks own the message-state lock while enqueuing the
     * shallow list, so the coalescer can capture a consistent transport copy.</p>
     *
     * @return a defensive list copy
     */
    public List<ClaudeSession.Message> getMessages() {
        synchronized (messageStateLock) {
            messageMaterializer.run();
            return new ArrayList<>(messages);
        }
    }

    /** Check the current transcript before allowing a preview outside the working directories. */
    public boolean hasCompletedImageView(String path) {
        synchronized (messageStateLock) {
            return MessageStructure.hasCompletedImageView(messages, path);
        }
    }

    /**
     * Return an independent deep copy suitable for asynchronous transport.
     *
     * @return a stable message snapshot
     */
    List<ClaudeSession.Message> getMessagesSnapshot() {
        synchronized (messageStateLock) {
            messageMaterializer.run();
            return StreamMessageCoalescer.copyMessagesForTransport(messages);
        }
    }

    /**
     * Return the live message list for code that already owns the message-state lock.
     *
     * <p>Callers must hold {@link #getMessageStateLock()} for the entire read or write
     * operation. The list is intentionally exposed only for the provider handlers that
     * update individual message objects in place.</p>
     *
     * @return the live message list
     */
    public List<ClaudeSession.Message> getMessagesReference() {
        return messages;
    }

    /**
     * Return the lock that protects the message list and every nested raw message tree.
     *
     * @return the message-state lock
     */
    public Object getMessageStateLock() {
        return messageStateLock;
    }

    public String getSummary() {
        return summary;
    }

    /**
     * Accept the header title only while the originating Claude session is bound.
     * A blank title clears the stored header title so completion notifications fall back to the turn prompt.
     */
    public void syncCompletionTitle(String sessionId, String title) {
        synchronized (this.messageStateLock) {
            if ("claude".equals(this.provider) && title != null && sessionId != null && !sessionId.isBlank()
                    && sessionId.equals(this.sessionId)) {
                String trimmed = title.strip();
                this.displayedTitle = trimmed.isEmpty() ? null : trimmed;
            }
        }
    }

    /** Use the current prompt until the Claude webview has supplied its resolved title. */
    public String getCompletionTitle() {
        synchronized (this.messageStateLock) {
            if (!"claude".equals(this.provider)) {
                return this.summary;
            }
            return this.displayedTitle != null ? this.displayedTitle : this.turnPromptSummary;
        }
    }

    public long getLastModifiedTime() {
        return lastModifiedTime;
    }

    public String getCwd() {
        return cwd;
    }

    public String getPermissionMode() {
        return permissionMode;
    }

    public String getModel() {
        return model;
    }

    public String getProvider() {
        return provider;
    }

    public String getReasoningEffort() {
        return reasoningEffort;
    }

    public boolean isClaudeUltracode() {
        return claudeUltracode;
    }

    public void setClaudeUltracode(boolean enabled) {
        this.claudeUltracode = enabled;
    }

    public Boolean getGeminiSandbox() {
        return geminiSandbox;
    }

    public void setGeminiSandbox(Boolean enabled) {
        this.geminiSandbox = enabled;
    }

    public String getCodexServiceTier() {
        return codexServiceTier;
    }

    public String getDshPreset() {
        return dshPreset;
    }

    public String getOmpApprovalMode() {
        return ompApprovalMode;
    }

    public String getRuntimeSessionEpoch() {
        return runtimeSessionEpoch;
    }

    public List<String> getSlashCommands() {
        return new ArrayList<>(slashCommands);
    }



    public boolean isPsiContextEnabled() {
        return psiContextEnabled;
    }

    // Setters
    public void setSessionId(String sessionId) {
        synchronized (messageStateLock) {
            if (!java.util.Objects.equals(this.sessionId, sessionId)) {
                // Native recovery may replace a provider ID mid-turn without replacing its actor.
                // Initial identity discovery also preserves an already completed turn's terminal event.
                if (!executionState.hasLiveTurn() && (this.sessionId != null || executionState.currentTurn() == null)) {
                    rebindExecution();
                }
                this.sessionId = sessionId;
                this.displayedTitle = null;
            }
        }
    }

    /** History selection is a binding change even before the first provider-assigned ID arrives. */
    public void setRestoredSessionId(String sessionId) {
        synchronized (messageStateLock) {
            if (!java.util.Objects.equals(this.sessionId, sessionId)) {
                rebindExecution();
                this.sessionId = sessionId;
                this.displayedTitle = null;
            }
        }
    }

    public void setChannelId(String channelId) {
        this.channelId = channelId;
    }

    public void setBusy(boolean busy) {
        this.busy = busy;
    }

    /**
     * Set the loading flag directly.
     *
     * <p>This is the unclaimed path: it takes ownership of the flag for whoever
     * called it, so a history load still in flight can no longer clear it when it
     * finishes. Asynchronous owners release it atomically through {@link #releaseLoading(Object)}.</p>
     *
     * @param loading the new loading state
     */
    public void setLoading(boolean loading) {
        synchronized (messageStateLock) {
            this.loading = loading;
            this.loadingOwner = null;
        }
    }

    /**
     * Claim the loading flag for an asynchronous operation.
     *
     * @param owner identifies the operation; compared by identity
     */
    public void claimLoading(Object owner) {
        synchronized (messageStateLock) {
            this.loading = true;
            this.loadingOwner = owner;
        }
    }

    /**
     * Return whether {@code owner} is the operation currently allowed to clear the
     * loading flag. An owner that was superseded must leave the flag alone.
     *
     * @param owner the operation asking
     * @return true when the flag still belongs to this owner
     */
    public boolean ownsLoading(Object owner) {
        return this.loadingOwner == owner;
    }

    /**
     * Release loading only if the asynchronous operation still owns it.
     *
     * @param owner the operation completing
     * @return true when this operation released the flag
     */
    public boolean releaseLoading(Object owner) {
        synchronized (messageStateLock) {
            if (!ownsLoading(owner)) {
                return false;
            }
            this.loadingOwner = null;
            this.loading = false;
            return true;
        }
    }

    public void setError(String error) {
        this.error = error;
    }

    public void setSummary(String summary) {
        this.summary = summary;
    }

    public void setLastModifiedTime(long lastModifiedTime) {
        this.lastModifiedTime = lastModifiedTime;
    }

    public void setCwd(String cwd) {
        this.cwd = cwd;
    }

    /**
     * Updates the active permission mode after normalizing provider-specific and legacy aliases.
     *
     * @param permissionMode Permission mode identifier, or null to clear
     */
    public void setPermissionMode(String permissionMode) {
        if (permissionMode == null) {
            this.permissionMode = null;
            return;
        }
        String normalizedMode = permissionMode.trim();
        if ("autoEdit".equals(normalizedMode)) {
            normalizedMode = "acceptEdits";
        }
        if ("sandbox".equals(normalizedMode)) {
            // Migrate legacy Gemini "sandbox" permissionMode to the independent sandbox toggle.
            if ("gemini".equals(this.provider)) {
                this.geminiSandbox = true;
            }
            normalizedMode = "default";
        }
        if (!VALID_PERMISSION_MODES.contains(normalizedMode)) {
            // Reject unrecognized modes silently to prevent injection of arbitrary strings
            return;
        }
        this.permissionMode = normalizedMode;
    }

    public void setModel(String model) {
        this.model = normalizeRetiredModelId(model);
    }

    /**
     * Store the model id exactly as given, skipping retired-id migration.
     *
     * <p>Used for explicit user selections (the webview's {@code set_model}), where
     * the id may be a user-defined custom model. The user typed that id on
     * purpose, so it must reach the CLI unchanged even if it is in the retired
     * table - the API error is the right feedback, not a silent substitute.
     * Restore paths (persisted tab state, history, session templates) keep using
     * {@link #setModel(String)} so stale built-in ids still self-heal.</p>
     */
    public void setModelVerbatim(String model) {
        this.model = model == null ? null : model.trim();
    }

    /**
     * Migrate retired Claude model ids to their live replacement on write.
     *
     * <p>Persisted tab state (.idea/claudeCodeTabState.xml) and history sessions keep
     * whatever model id was saved forever. When a model is retired from the API
     * (sonnet-4-6, sonnet-4-7, ...), restoring such a tab would otherwise spawn a CLI
     * pinned to a dead model that fails on every send ("It may not exist or you may
     * not have access to it") - see #1678. Migrating here self-heals restored tabs
     * without touching the persisted XML.</p>
     *
     * <p>Only ids that actually fail at the API belong here. claude-opus-4-6 is still
     * served and is commonly added as a custom model, so it is intentionally absent:
     * listing it rewrote the user's explicit choice to opus-5.</p>
     *
     * @param model raw model id (may be null, blank, carry a [1m] suffix, or be retired)
     * @return the model id to store - retired ids mapped to their live replacement,
     *         anything else (including non-Claude ids) passed through unchanged
     */
    public static String normalizeRetiredModelId(String model) {
        if (model == null) {
            return null;
        }
        String trimmed = model.trim();
        if (trimmed.isEmpty()) {
            // Blank input normalizes to "" like every other path returns trimmed.
            return trimmed;
        }
        String base = trimmed;
        boolean oneM = false;
        if (base.endsWith("[1m]")) {
            base = base.substring(0, base.length() - "[1m]".length());
            oneM = true;
        }
        switch (base) {
            case "claude-sonnet-4-6":
            case "claude-sonnet-4-7":
                base = DEFAULT_CLAUDE_MODEL_ID;
                break;
            case "claude-opus-4-8":
                base = "claude-opus-5-5";
                break;
            default:
                return trimmed;
        }
        return oneM ? base + "[1m]" : base;
    }

    /**
     * Updates the active provider, rebinding execution state and normalizing incompatible permission modes.
     *
     * @param provider Provider identifier
     */
    public void setProvider(String provider) {
        synchronized (messageStateLock) {
            if (!java.util.Objects.equals(this.provider, provider)) {
                rebindExecution();
                this.provider = provider;
                this.displayedTitle = null;
                if (!"gemini".equals(provider) && "sandbox".equals(this.permissionMode)) {
                    this.permissionMode = "default";
                }
            }
        }
    }

    public void setReasoningEffort(String reasoningEffort) {
        if (reasoningEffort == null || reasoningEffort.trim().isEmpty()) {
            this.reasoningEffort = null;
            return;
        }
        String trimmed = reasoningEffort.trim();
        if (!isValidReasoningEffort(trimmed)) {
            return;
        }
        this.reasoningEffort = trimmed;
    }

    public void setCodexServiceTier(String codexServiceTier) {
        this.codexServiceTier = codexServiceTier;
    }

    public void setDshPreset(String preset) {
        if (isValidDshPreset(preset)) {
            this.dshPreset = preset.trim();
        }
    }

    public void setOmpApprovalMode(String mode) {
        this.ompApprovalMode = normalizeOmpApprovalMode(mode);
    }

    public void setRuntimeSessionEpoch(String runtimeSessionEpoch) {
        synchronized (messageStateLock) {
            String epoch = runtimeSessionEpoch == null || runtimeSessionEpoch.trim().isEmpty()
                    ? UUID.randomUUID().toString() : runtimeSessionEpoch;
            if (!this.runtimeSessionEpoch.equals(epoch)) {
                rebindExecution();
                this.runtimeSessionEpoch = epoch;
            }
        }
    }

    public String rotateRuntimeSessionEpoch() {
        String newEpoch = UUID.randomUUID().toString();
        setRuntimeSessionEpoch(newEpoch);
        return newEpoch;
    }

    /**
     * Retires the binding (new execution state and turn owner) and releases busy, plus loading unless
     * history owns it. It never notifies the webview; callers that keep the page must do so.
     */
    private void rebindExecution() {
        this.turnPromptSummary = null;
        executionState = new SessionExecutionState(this::notifyExecutionChanged);
        turnOwner = new Object();
        busy = false;
        if (loadingOwner == null) {
            loading = false;
        }
        notifyExecutionChanged();
    }

    public void setSlashCommands(List<String> slashCommands) {
        this.slashCommands = new ArrayList<>(slashCommands);
    }



    public void setPsiContextEnabled(boolean psiContextEnabled) {
        this.psiContextEnabled = psiContextEnabled;
    }

    /**
     * Add a message to the history.
     */
    public void addMessage(ClaudeSession.Message message) {
        synchronized (messageStateLock) {
            messages.add(message);
        }
    }

    /**
     * Replace the complete message history atomically.
     *
     * @param replacementMessages the already parsed message list
     */
    public void replaceMessages(List<ClaudeSession.Message> replacementMessages) {
        synchronized (messageStateLock) {
            messageMaterializer.run();
            messageMaterializer = () -> { };
            messages.clear();
            messages.addAll(replacementMessages);
        }
    }

    /**
     * Prepend earlier history messages atomically.
     *
     * @param earlierMessages the already parsed, older messages
     */
    public void prependMessages(List<ClaudeSession.Message> earlierMessages) {
        synchronized (messageStateLock) {
            messageMaterializer.run();
            messages.addAll(0, earlierMessages);
        }
    }

    /**
     * Clear all messages.
     */
    public void clearMessages() {
        synchronized (messageStateLock) {
            messageMaterializer.run();
            messageMaterializer = () -> { };
            messages.clear();
        }
    }

    /**
     * Update the last modified time to the current time.
     */
    public void updateLastModifiedTime() {
        this.lastModifiedTime = System.currentTimeMillis();
    }
}
