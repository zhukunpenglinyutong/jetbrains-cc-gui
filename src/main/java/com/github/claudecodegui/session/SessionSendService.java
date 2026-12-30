package com.github.claudecodegui.session;

import com.github.claudecodegui.cli.CliToolId;
import com.github.claudecodegui.i18n.ClaudeCodeGuiBundle;
import com.github.claudecodegui.markdown.MarkdownReviewPrompt;
import com.github.claudecodegui.markdown.MarkdownReviewService;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.github.claudecodegui.settings.CodexSettingsManager;
import com.github.claudecodegui.settings.SessionSupplierCatalog;
import com.github.claudecodegui.notifications.ClaudeNotifier;
import com.github.claudecodegui.provider.claude.ClaudeSDKBridge;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.github.claudecodegui.provider.gemini.GeminiCliBridge;
import com.github.claudecodegui.provider.grok.GrokSDKBridge;
import com.github.claudecodegui.provider.grok.GrokUsageLedger;
import com.github.claudecodegui.provider.common.MarkerCliBridge;
import com.github.claudecodegui.provider.pi.PiCliBridge;
import com.github.claudecodegui.provider.zcode.ZcodeSDKBridge;
import com.github.claudecodegui.provider.common.MessageCallback;
import com.github.claudecodegui.provider.common.SDKResult;
import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.project.Project;

import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;

/**
 * Owns message-send orchestration while ClaudeSession remains the public session facade.
 */
public class SessionSendService {

    private static final Logger LOG = Logger.getInstance(SessionSendService.class);
    public static final String CODEX_FAST_SERVICE_TIER = "fast";
    private static final String PROVIDER_GROK = "grok";
    private static final String PROVIDER_ZCODE = "zcode";
    private static final String PROVIDER_GEMINI = "gemini";
    private static final String PROVIDER_PI = "pi";

    private final Project project;
    private final SessionState state;
    private final SessionCallbackFacade callbackFacade;
    private final MessageParser messageParser;
    private final MessageMerger messageMerger;
    private final Gson gson;
    private final ClaudeSDKBridge claudeSDKBridge;
    private final CodexSDKBridge codexSDKBridge;
    private final GrokSDKBridge grokSDKBridge;
    private final ZcodeSDKBridge zcodeSDKBridge;
    private final Map<String, MarkerCliBridge> cliBridges;
    private final SessionContextService contextService;
    private final MarkdownReviewPrompt.SessionContext markdownReviewContext = new MarkdownReviewPrompt.SessionContext();

    // Guarded by the message lock. A Stop before dispatch is local to this turn.
    private static final class PendingSend {
        final Object owner;
        CompletableFuture<?> read;
        boolean cancelled;

        PendingSend(Object owner) {
            this.owner = owner;
        }
    }

    private PendingSend pending;

    public SessionSendService(
            Project project,
            SessionState state,
            SessionCallbackFacade callbackFacade,
            MessageParser messageParser,
            MessageMerger messageMerger,
            Gson gson,
            ClaudeSDKBridge claudeSDKBridge,
            CodexSDKBridge codexSDKBridge,
            Map<String, MarkerCliBridge> cliBridges,
            SessionContextService contextService
    ) {
        this(project, state, callbackFacade, messageParser, messageMerger, gson,
                claudeSDKBridge, codexSDKBridge, cliBridges, contextService, null);
    }

    public SessionSendService(
            Project project,
            SessionState state,
            SessionCallbackFacade callbackFacade,
            MessageParser messageParser,
            MessageMerger messageMerger,
            Gson gson,
            ClaudeSDKBridge claudeSDKBridge,
            CodexSDKBridge codexSDKBridge,
            Map<String, MarkerCliBridge> cliBridges,
            SessionContextService contextService,
            GrokSDKBridge grokSDKBridge
    ) {
        this(project, state, callbackFacade, messageParser, messageMerger, gson,
                claudeSDKBridge, codexSDKBridge, cliBridges, contextService, grokSDKBridge, null);
    }

    public SessionSendService(
            Project project,
            SessionState state,
            SessionCallbackFacade callbackFacade,
            MessageParser messageParser,
            MessageMerger messageMerger,
            Gson gson,
            ClaudeSDKBridge claudeSDKBridge,
            CodexSDKBridge codexSDKBridge,
            Map<String, MarkerCliBridge> cliBridges,
            SessionContextService contextService,
            GrokSDKBridge grokSDKBridge,
            ZcodeSDKBridge zcodeSDKBridge
    ) {
        this.project = project;
        this.state = state;
        this.callbackFacade = callbackFacade;
        this.messageParser = messageParser;
        this.messageMerger = messageMerger;
        this.gson = gson;
        this.claudeSDKBridge = claudeSDKBridge;
        this.codexSDKBridge = codexSDKBridge;
        this.grokSDKBridge = grokSDKBridge;
        this.zcodeSDKBridge = zcodeSDKBridge;
        this.cliBridges = cliBridges != null ? cliBridges : Collections.emptyMap();
        this.contextService = contextService;
    }

    public void prepareContextCollector(EditorContextCollector contextCollector) {
        contextCollector.setPsiContextEnabled(state.isPsiContextEnabled());
        contextCollector.setAutoOpenFileEnabled(readAutoOpenFileEnabled());
    }

    /** Publish the new turn with its prompt fallback while keeping the first send as the status summary. */
    public Object updateSessionStateForSend(ClaudeSession.Message userMessage, String normalizedInput) {
        String prompt = userMessage.content != null && !userMessage.content.isEmpty()
                ? userMessage.content
                : (normalizedInput != null ? normalizedInput : "");
        String reviewSummary = MarkdownReviewPrompt.displaySummary(prompt);
        String text = reviewSummary != null ? reviewSummary : prompt;
        String promptSummary = text.codePointCount(0, text.length()) > 45 ? text.substring(0, text.offsetByCodePoints(0, 45)) + "..." : text;
        Object turnOwner;
        boolean firstSend;
        // Fence previous callbacks before publishing the new question and busy state.
        synchronized (this.state.getMessageStateLock()) {
            turnOwner = this.state.beginTurn(promptSummary);
            this.pending = new PendingSend(turnOwner);
            firstSend = this.state.getSummary() == null;
            if (firstSend) {
                this.state.setSummary(promptSummary);
            }
            this.state.addMessage(userMessage);
            this.callbackFacade.notifyMessageUpdate(this.state.getMessages());
        }

        if (firstSend) {
            this.callbackFacade.notifySummaryReceived(promptSummary);
        }

        this.state.updateLastModifiedTime();
        ClaudeNotifier.setWaiting(this.project);
        this.callbackFacade.notifyStateChange(this.state.isBusy(), this.state.isLoading(), this.state.getError());
        return turnOwner;
    }

    boolean canSend(Object owner) {
        synchronized (state.getMessageStateLock()) {
            return state.isCurrentTurn(owner) && (pending == null || pending.owner != owner || !pending.cancelled);
        }
    }

    void trackEditorRead(Object owner, CompletableFuture<JsonObject> read) {
        synchronized (state.getMessageStateLock()) {
            if (pending != null && pending.owner == owner && canSend(owner)) {
                pending.read = read;
                state.getExecutionState().bindBackendFuture(state.executionTurnForOwner(owner), read);
                return;
            }
        }
        read.cancel(false);
    }

    boolean cancelPendingSend(Object owner) {
        synchronized (state.getMessageStateLock()) {
            if (pending == null || pending.owner != owner || !state.isCurrentTurn(owner)) {
                return false;
            }
            pending.cancelled = true;
            if (pending.read != null) {
                pending.read.cancel(false);
                pending.read = null;
            }
            return true;
        }
    }

    void finishPendingSend(Object owner) {
        synchronized (state.getMessageStateLock()) {
            if (pending != null && pending.owner == owner) {
                pending = null;
            }
        }
    }

    // Race Stop against the handoff after provider-specific setup, without holding the lock during SDK I/O.
    private boolean claimDispatch(Object owner) {
        synchronized (state.getMessageStateLock()) {
            if (!canSend(owner)) {
                return false;
            }
            pending = null;
            return true;
        }
    }

    public CompletableFuture<Void> sendMessageToProvider(
            String channelId,
            String input,
            List<ClaudeSession.Attachment> attachments,
            JsonObject openedFilesJson,
            String externalAgentPrompt,
            List<String> fileTagPaths,
            String requestedPermissionMode,
            String requestedReasoningEffort,
            String requestedCodexFastMode,
            String requestedDshPreset
    ) {
        return sendMessageToProvider(
                channelId, input, attachments, openedFilesJson, externalAgentPrompt,
                fileTagPaths, requestedPermissionMode, requestedReasoningEffort,
                requestedCodexFastMode, requestedDshPreset, null, null);
    }

    /**
     * Send a message while preserving the frontend's native client identity.
     *
     * @param channelId chat host identifier
     * @param input normalized user input
     * @param attachments user attachments
     * @param openedFilesJson editor context
     * @param externalAgentPrompt selected role instructions
     * @param fileTagPaths selected file references
     * @param requestedPermissionMode requested permission mode
     * @param requestedReasoningEffort requested reasoning effort
     * @param requestedCodexFastMode requested Codex service tier
     * @param requestedDshPreset requested DSH preset
     * @param clientMessageId stable optimistic-message identity
     * @return future completed after the provider turn has finished
     */
    public CompletableFuture<Void> sendMessageToProvider(
            String channelId,
            String input,
            List<ClaudeSession.Attachment> attachments,
            JsonObject openedFilesJson,
            String externalAgentPrompt,
            List<String> fileTagPaths,
            String requestedPermissionMode,
            String requestedReasoningEffort,
            String requestedCodexFastMode,
            String requestedDshPreset,
            String clientMessageId
    ) {
        return sendMessageToProvider(
                channelId, input, attachments, openedFilesJson, externalAgentPrompt,
                fileTagPaths, requestedPermissionMode, requestedReasoningEffort,
                requestedCodexFastMode, requestedDshPreset, clientMessageId, null);
    }

    /**
     * Send a message with stable identity and native Codex settings.
     *
     * @param channelId chat host identifier
     * @param input normalized user input
     * @param attachments user attachments
     * @param openedFilesJson editor context
     * @param externalAgentPrompt selected role instructions
     * @param fileTagPaths selected file references
     * @param requestedPermissionMode requested permission mode
     * @param requestedReasoningEffort requested reasoning effort
     * @param requestedCodexFastMode requested Codex service tier
     * @param requestedDshPreset requested DSH preset
     * @param clientMessageId stable optimistic-message identity
     * @param nativeCodexSettings filtered native Codex settings
     * @return future completed after the provider turn has finished
     */
    public CompletableFuture<Void> sendMessageToProvider(
            String channelId,
            String input,
            List<ClaudeSession.Attachment> attachments,
            JsonObject openedFilesJson,
            String externalAgentPrompt,
            List<String> fileTagPaths,
            String requestedPermissionMode,
            String requestedReasoningEffort,
            String requestedCodexFastMode,
            String requestedDshPreset,
            String clientMessageId,
            JsonObject nativeCodexSettings
    ) {
        return sendMessageToProvider(channelId, input, attachments, openedFilesJson, externalAgentPrompt, fileTagPaths,
                requestedPermissionMode, requestedReasoningEffort, requestedCodexFastMode, requestedDshPreset,
                null, clientMessageId, nativeCodexSettings, null, state.getTurnOwner());
    }

    public CompletableFuture<Void> sendMessageToProvider(
            String channelId, String input, List<ClaudeSession.Attachment> attachments, JsonObject openedFilesJson,
            String externalAgentPrompt, List<String> fileTagPaths, String requestedPermissionMode,
            String requestedReasoningEffort, String requestedCodexFastMode, String requestedDshPreset, Object expectedTurnOwner
    ) {
        return sendMessageToProvider(channelId, input, attachments, openedFilesJson, externalAgentPrompt, fileTagPaths,
                requestedPermissionMode, requestedReasoningEffort, requestedCodexFastMode, requestedDshPreset,
                null, null, null, null, expectedTurnOwner);
    }

    /**
     * @param requestedOmpApprovalMode OMP approval mode this message was sent with
     *                                 ("" = OMP's own setting), or null when the sender states none
     */
    public CompletableFuture<Void> sendMessageToProvider(
            String channelId, String input, List<ClaudeSession.Attachment> attachments, JsonObject openedFilesJson,
            String externalAgentPrompt, List<String> fileTagPaths, String requestedPermissionMode,
            String requestedReasoningEffort, String requestedCodexFastMode, String requestedDshPreset,
            String requestedOmpApprovalMode, String clientMessageId, JsonObject nativeCodexSettings,
            Object expectedTurnOwner
    ) {
        return sendMessageToProvider(channelId, input, attachments, openedFilesJson, externalAgentPrompt, fileTagPaths,
                requestedPermissionMode, requestedReasoningEffort, requestedCodexFastMode, requestedDshPreset,
                requestedOmpApprovalMode, clientMessageId, nativeCodexSettings, null, expectedTurnOwner);
    }

    /**
     * Routes a user turn to the active provider while verifying turn ownership.
     *
     * @param channelId Chat host identifier
     * @param input Normalized user input
     * @param attachments User attachments
     * @param openedFilesJson Editor context
     * @param externalAgentPrompt Selected role instructions
     * @param fileTagPaths Selected file references
     * @param requestedPermissionMode Requested permission mode
     * @param requestedReasoningEffort Requested reasoning effort
     * @param requestedCodexFastMode Requested Codex service tier
     * @param requestedDshPreset Requested DSH preset
     * @param clientMessageId Stable optimistic-message identity
     * @param nativeCodexSettings Filtered native Codex settings
     * @param expectedTurnOwner Turn ownership marker expected to remain active
     * @return future completed after the provider turn has finished
     */
    public CompletableFuture<Void> sendMessageToProvider(
            String channelId, String input, List<ClaudeSession.Attachment> attachments, JsonObject openedFilesJson,
            String externalAgentPrompt, List<String> fileTagPaths, String requestedPermissionMode,
            String requestedReasoningEffort, String requestedCodexFastMode, String requestedDshPreset,
            String clientMessageId, JsonObject nativeCodexSettings, Boolean requestedClaudeUltracode
    ) {
        return sendMessageToProvider(channelId, input, attachments, openedFilesJson, externalAgentPrompt, fileTagPaths,
                requestedPermissionMode, requestedReasoningEffort, requestedCodexFastMode, requestedDshPreset,
                null, clientMessageId, nativeCodexSettings, requestedClaudeUltracode, state.getTurnOwner());
    }

    /** Retains both the submitted workflow selection and its upstream execution owner. */
    public CompletableFuture<Void> sendMessageToProvider(
            String channelId, String input, List<ClaudeSession.Attachment> attachments, JsonObject openedFilesJson,
            String externalAgentPrompt, List<String> fileTagPaths, String requestedPermissionMode,
            String requestedReasoningEffort, String requestedCodexFastMode, String requestedDshPreset,
            String requestedOmpApprovalMode, String clientMessageId, JsonObject nativeCodexSettings,
            Boolean requestedClaudeUltracode, Object expectedTurnOwner
    ) {
        TurnSendPreferences preferences = new TurnSendPreferences(
                requestedPermissionMode,
                requestedReasoningEffort,
                requestedCodexFastMode,
                requestedDshPreset,
                requestedOmpApprovalMode,
                clientMessageId,
                nativeCodexSettings,
                requestedClaudeUltracode,
                null
        );
        return sendMessageToProvider(channelId, input, attachments, openedFilesJson, externalAgentPrompt,
                fileTagPaths, preferences, expectedTurnOwner);
    }

    /** Routes the turn with its captured per-turn preferences and execution owner. */
    public CompletableFuture<Void> sendMessageToProvider(
            String channelId, String input, List<ClaudeSession.Attachment> attachments, JsonObject openedFilesJson,
            String externalAgentPrompt, List<String> fileTagPaths, TurnSendPreferences preferences,
            Object expectedTurnOwner
    ) {
        if (!canSend(expectedTurnOwner)) {
            return CompletableFuture.completedFuture(null);
        }
        TurnSendPreferences prefs = preferences != null ? preferences : TurnSendPreferences.EMPTY;
        String requestedPermissionMode = prefs.permissionMode();
        String requestedReasoningEffort = prefs.reasoningEffort();
        String requestedCodexFastMode = prefs.codexFastMode();
        String requestedDshPreset = prefs.dshPreset();
        String requestedOmpApprovalMode = prefs.ompApprovalMode();
        String clientMessageId = prefs.clientMessageId();
        JsonObject nativeCodexSettings = prefs.nativeCodexSettings();
        Boolean requestedClaudeUltracode = prefs.claudeUltracode();
        Boolean requestedGeminiSandbox = prefs.geminiSandbox();
        String agentPrompt = externalAgentPrompt;
        if (agentPrompt == null) {
            agentPrompt = getAgentPrompt();
            LOG.info("[Agent] Using agent from global setting (fallback)");
        } else {
            LOG.info("[Agent] Using agent from message (per-tab selection)");
        }

        String currentProvider = state.getProvider();
        // Claude's persistent runtime receives the stable append once when it is
        // created; subsequent turns reuse it. Changing the append restarts the runtime,
        // which fails while background tasks run, so it is latched as soon as the
        // feature is enabled rather than on the first review. Other providers use their
        // existing hidden agent-context path only on turns containing review snapshots.
        boolean restoredReviews = "claude".equals(currentProvider) && !markdownReviewContext.isActiveFor(state.getRuntimeSessionEpoch())
                && (markdownReviewsEnabled() || state.getMessages().stream().anyMatch(message ->
                message.type == ClaudeSession.Message.Type.USER && MarkdownReviewPrompt.hasReview(message.content)));
        agentPrompt = markdownReviewContext.apply(currentProvider, input, agentPrompt, state.getRuntimeSessionEpoch(), restoredReviews);
        String sessionModeBeforeSend = state.getPermissionMode();
        String normalizedRequestedMode = normalizeRequestedPermissionMode(requestedPermissionMode);
        String effectivePermissionMode = resolveEffectivePermissionMode(
                currentProvider,
                normalizedRequestedMode,
                sessionModeBeforeSend
        );

        LOG.info(
                "[ModeSync][Backend] provider=" + currentProvider
                        + ", requested=" + (normalizedRequestedMode != null ? normalizedRequestedMode : "(none)")
                        + ", session=" + (sessionModeBeforeSend != null ? sessionModeBeforeSend : "(none)")
                        + ", effective=" + effectivePermissionMode
        );

        // Claude resolves the per-turn disable before normalizing or inheriting a level.
        String normalizedRequestedEffort = "claude".equals(currentProvider)
                ? requestedReasoningEffort : normalizeRequestedReasoningEffort(requestedReasoningEffort);

        if ("codex".equals(currentProvider)) {
            String effectiveCodexServiceTier = resolveEffectiveCodexServiceTier(
                    requestedCodexFastMode,
                    state.getCodexServiceTier()
            );
            return sendToCodex(
                    channelId,
                    input,
                    attachments,
                    openedFilesJson,
                    agentPrompt,
                    fileTagPaths,
                    effectivePermissionMode,
                    normalizedRequestedEffort,
                    effectiveCodexServiceTier,
                    clientMessageId,
                    nativeCodexSettings,
                    expectedTurnOwner
            );
        }

        if (PROVIDER_GROK.equals(currentProvider) && grokSDKBridge != null) {
            return sendToGrok(
                    channelId,
                    input,
                    attachments,
                    openedFilesJson,
                    agentPrompt,
                    fileTagPaths,
                    effectivePermissionMode,
                    normalizedRequestedEffort,
                    expectedTurnOwner
            );
        }
        if (PROVIDER_ZCODE.equals(currentProvider) && zcodeSDKBridge != null) {
            return sendToZcode(
                    channelId,
                    input,
                    attachments,
                    openedFilesJson,
                    agentPrompt,
                    fileTagPaths,
                    effectivePermissionMode,
                    normalizedRequestedEffort,
                    expectedTurnOwner
            );
        }

        if (cliBridges.containsKey(currentProvider) && !isDedicatedSdkProvider(currentProvider)) {
            if ("dsh".equals(currentProvider) && requestedDshPreset != null) {
                state.setDshPreset(requestedDshPreset);
            }
            if ("omp".equals(currentProvider) && requestedOmpApprovalMode != null) {
                state.setOmpApprovalMode(requestedOmpApprovalMode);
            }
            // A legacy turn requested terminal isolation via the mode before the toggle existed.
            // An explicit toggle wins over that legacy mode and the tab preference.
            boolean geminiSandbox = requestedGeminiSandbox != null ? requestedGeminiSandbox
                    : "sandbox".equals(normalizedRequestedMode) || Boolean.TRUE.equals(state.getGeminiSandbox());
            return sendToCliProvider(
                    currentProvider,
                    channelId,
                    input,
                    attachments,
                    openedFilesJson,
                    agentPrompt,
                    fileTagPaths,
                    normalizedRequestedEffort,
                    effectivePermissionMode,
                    requestedOmpApprovalMode,
                    geminiSandbox,
                    expectedTurnOwner
            );
        }

        // Registered CLI tool whose bridge is not registered: fail loudly via
        // the channel error path instead of silently routing the turn to the
        // Claude SDK. Grok and ZCode keep their historic fallthrough when their
        // bridges are missing.
        CliToolId cliTool = !isDedicatedSdkProvider(currentProvider)
                ? CliToolId.fromId(currentProvider)
                : null;
        if (cliTool != null && !cliBridges.containsKey(currentProvider)) {
            LOG.warn("[Lifecycle] provider=" + currentProvider
                    + " has no CLI bridge; rejecting send instead of falling through to claude");
            MessageCallback handler = createCliMessageHandler(currentProvider, expectedTurnOwner);
            handler.onError(ClaudeCodeGuiBundle.message(
                    "error.cliProviderNotImplemented",
                    cliTool.getDisplayName()
            ));
            return CompletableFuture.completedFuture(null);
        }

        return sendToClaude(channelId, input, attachments, openedFilesJson, agentPrompt,
                effectivePermissionMode, normalizedRequestedEffort,
                requestedClaudeUltracode != null ? requestedClaudeUltracode : state.isClaudeUltracode(),
                clientMessageId, expectedTurnOwner);
    }

    private static boolean isDedicatedSdkProvider(String provider) {
        return PROVIDER_GROK.equals(provider) || PROVIDER_ZCODE.equals(provider);
    }

    public static String normalizeRequestedReasoningEffort(String effort) {
        if (effort == null) {
            return null;
        }
        String trimmed = effort.trim();
        if (trimmed.isEmpty()) {
            return null;
        }
        if (SessionState.isValidReasoningEffort(trimmed)) {
            return trimmed;
        }
        LOG.warn("[ReasoningEffort][Backend] Invalid requested reasoningEffort ignored: " + effort);
        return null;
    }

    public static String resolveEffectiveReasoningEffort(String provider, String requested, String session) {
        if ("claude".equals(provider) && "disabled".equals(requested)) {
            return null;
        }
        String effort = normalizeRequestedReasoningEffort(requested);
        if (effort == null) {
            effort = normalizeRequestedReasoningEffort(session);
        }
        // Native ultra is a Codex effort, while Claude uses its independent ultracode flag.
        return "ultra".equals(effort) && !"codex".equals(provider) ? null : effort;
    }

    public static String normalizeRequestedPermissionMode(String mode) {
        if (mode == null) {
            return null;
        }
        String trimmed = mode.trim();
        if (trimmed.isEmpty()) {
            return null;
        }
        if ("autoEdit".equals(trimmed)) {
            return "acceptEdits";
        }
        if (SessionState.isValidPermissionMode(trimmed)) {
            return trimmed;
        }
        LOG.warn("[ModeSync][Backend] Invalid requested permissionMode ignored: " + mode);
        return null;
    }

    /**
     * Resolves the effective permission mode for a turn, normalizing modes unsupported by the target provider.
     *
     * @param provider Active provider identifier
     * @param requestedMode Explicitly requested permission mode for the turn, or null
     * @param sessionMode Current session permission mode fallback, or null
     * @return effective permission mode for the provider turn
     */
    public static String resolveEffectivePermissionMode(String provider, String requestedMode, String sessionMode) {
        String resolvedMode = requestedMode;
        if (resolvedMode == null) {
            resolvedMode = normalizeRequestedPermissionMode(sessionMode);
        }
        if (resolvedMode == null) {
            resolvedMode = "default";
        }
        if ("sandbox".equals(resolvedMode)) {
            return "default";
        }

        boolean isProviderWithoutPlanMode = "grok".equals(provider)
                || "zcode".equals(provider)
                || (SessionProviderRouter.isCliProvider(provider)
                        && !"omp".equals(provider) && !PROVIDER_GEMINI.equals(provider));
        boolean isCliProviderWithoutNativeAuto = SessionProviderRouter.isCliProvider(provider)
                && !PROVIDER_GEMINI.equals(provider);
        // Grok and ZCode run as full SDK bridges (not MarkerCli providers, so they
        // are absent from CLI_PROVIDER_IDS), but like the headless CLI providers
        // they have no plan-mode equivalent — so plan still downgrades to default.
        // EXCEPT omp, where "plan" is a model role (`omp --model plan`), not Claude
        // plan mode. Codex owns its native collaboration mode in app-server.
        // Gemini keeps plan and auto: its CLI natively supports both (`agy --mode plan`,
        // `agy --mode auto`, and ACP `session/set_mode`).
        // Native auto review is limited to Claude/Codex/Gemini; Grok retains its
        // existing internal auto-approve alias, while the Webview still hides auto there.
        if (isProviderWithoutPlanMode
                && "plan".equals(resolvedMode)) {
            return "default";
        }
        if (isCliProviderWithoutNativeAuto && "auto".equals(resolvedMode)) {
            return "default";
        }
        return resolvedMode;
    }

    public static String getCodexRuntimeAccessError(String accessMode) {
        if (CodemossSettingsService.CODEX_RUNTIME_ACCESS_MANAGED.equals(accessMode)
                || CodemossSettingsService.CODEX_RUNTIME_ACCESS_CLI_LOGIN.equals(accessMode)) {
            return null;
        }
        return ClaudeCodeGuiBundle.message("error.codexLocalAccessNotAuthorized");
    }

    public static String normalizeRequestedCodexServiceTier(String value) {
        if (value == null) {
            return null;
        }
        String trimmed = value.trim();
        if (trimmed.isEmpty()) {
            return null;
        }
        if ("fast".equalsIgnoreCase(trimmed) || "priority".equalsIgnoreCase(trimmed)) {
            return CODEX_FAST_SERVICE_TIER;
        }
        if ("normal".equalsIgnoreCase(trimmed)
                || "standard".equalsIgnoreCase(trimmed)
                || "default".equalsIgnoreCase(trimmed)
                || "none".equalsIgnoreCase(trimmed)) {
            return null;
        }
        LOG.warn("[Codex] Invalid fast mode/service tier ignored: " + value);
        return null;
    }

    public static String resolveEffectiveCodexServiceTier(String requestedValue, String sessionValue) {
        String requested = normalizeRequestedCodexServiceTier(requestedValue);
        if (requested != null) {
            return requested;
        }
        if (isExplicitCodexStandardMode(requestedValue)) {
            return null;
        }

        String session = normalizeRequestedCodexServiceTier(sessionValue);
        return session;
    }

    public static boolean isExplicitCodexStandardMode(String value) {
        if (value == null) {
            return false;
        }
        String trimmed = value.trim();
        return "normal".equalsIgnoreCase(trimmed)
                || "standard".equalsIgnoreCase(trimmed)
                || "default".equalsIgnoreCase(trimmed)
                || "none".equalsIgnoreCase(trimmed);
    }

    private CompletableFuture<Void> sendToCodex(
            String channelId,
            String input,
            List<ClaudeSession.Attachment> attachments,
            JsonObject openedFilesJson,
            String agentPrompt,
            List<String> fileTagPaths,
            String effectivePermissionMode,
            String requestedReasoningEffort,
            String effectiveCodexServiceTier,
            String clientMessageId,
            JsonObject nativeCodexSettings,
            Object expectedTurnOwner
    ) {
        CodexMessageHandler handler = new CodexMessageHandler(this.state,
                this.callbackFacade.getCallbackHandler(), clientMessageId, expectedTurnOwner);
        String accessMode = CodemossSettingsService.CODEX_RUNTIME_ACCESS_INACTIVE;
        try {
            accessMode = new CodemossSettingsService().getCodexRuntimeAccessMode();
        } catch (Exception e) {
            LOG.warn("[Codex] Failed to resolve runtime access mode: " + e.getMessage());
        }

        String accessError = getCodexRuntimeAccessError(accessMode);
        if (accessError != null && !codexSDKBridge.hasSessionSupplier()) {
            handler.onError(accessError);
            return CompletableFuture.completedFuture(null);
        }

        JsonObject turnSettings = nativeCodexSettings == null ? new JsonObject() : nativeCodexSettings.deepCopy();
        turnSettings.add("additionalContext", this.contextService.buildCodexAdditionalContext(
                openedFilesJson, fileTagPaths, this.codexSDKBridge::normalizePathForNode));
        String sessionInstructions = this.contextService.buildCodexSessionInstructions(agentPrompt, openedFilesJson);
        String supplier = this.state.getRuntimeSupplierId("codex");
        String configuredModel = codexSDKBridge.hasSessionSupplier() && !SessionSupplierCatalog.isNativeMode(supplier) ? this.state.getModel()
                : new CodexSettingsManager(this.gson).resolveModelAlias(this.state.getModel());

        if (!claimDispatch(expectedTurnOwner)) {
            return CompletableFuture.completedFuture(null);
        }
        handler.setCodexPricing(configuredModel, effectiveCodexServiceTier);
        return settleFromResult(expectedTurnOwner, codexSDKBridge.sendMessage(
                channelId,
                input != null ? input : "",
                this.state.getSessionId(),
                this.state.getCwd(),
                attachments,
                effectivePermissionMode,
                configuredModel,
                sessionInstructions,
                requestedReasoningEffort != null ? requestedReasoningEffort : this.state.getReasoningEffort(),
                effectiveCodexServiceTier,
                handler,
                clientMessageId,
                turnSettings
        ));
    }

    /** Provider handlers differ in bookkeeping; the result future settles every route the same way. */
    private CompletableFuture<Void> settleFromResult(Object expectedTurnOwner, CompletableFuture<SDKResult> backend) {
        SessionExecutionOwnership execution = state.executionOwnershipForOwner(expectedTurnOwner);
        if (execution != null) {
            execution.bindResult(backend);
        }
        return backend.thenApply(result -> null);
    }

    private CompletableFuture<Void> sendToGrok(
            String channelId,
            String input,
            List<ClaudeSession.Attachment> attachments,
            JsonObject openedFilesJson,
            String agentPrompt,
            List<String> fileTagPaths,
            String effectivePermissionMode,
            String requestedReasoningEffort,
            Object expectedTurnOwner
    ) {
        if (grokSDKBridge == null) {
            LOG.error("[Lifecycle] sendToGrok called but GrokSDKBridge is null");
            callbackFacade.notifyStateChange(false, false, "Grok bridge not available");
            return CompletableFuture.completedFuture(null);
        }
        GrokMessageHandler handler = new GrokMessageHandler(state, callbackFacade.getCallbackHandler(),
                new GrokUsageLedger(), expectedTurnOwner);
        Boolean streaming = readStreamingEnabled();
        final String runtimeSessionEpoch = state.getRuntimeSessionEpoch();
        final String currentModel = state.getModel();
        String projectBase = project != null ? project.getBasePath() : null;
        String guardedCwd = com.github.claudecodegui.util.PathUtils.guardWorkingDirectory(
                state.getCwd(), projectBase);
        if (guardedCwd == null) {
            guardedCwd = state.getCwd();
        } else if (state.getCwd() == null || !guardedCwd.equals(state.getCwd())) {
            LOG.warn("[Lifecycle] sendToGrok cwd guard: " + state.getCwd() + " -> " + guardedCwd);
            state.setCwd(guardedCwd);
        }
        LOG.info("[Lifecycle] sendToGrok sessionId=" + (state.getSessionId() != null ? state.getSessionId() : "(new)")
                + ", epoch=" + runtimeSessionEpoch
                + ", cwd=" + guardedCwd
                + ", model=" + currentModel
                + ", fileTags=" + (fileTagPaths != null ? fileTagPaths.size() : 0));

        if (!claimDispatch(expectedTurnOwner)) {
            return CompletableFuture.completedFuture(null);
        }
        return settleFromResult(expectedTurnOwner, grokSDKBridge.sendMessage(
                channelId,
                input,
                state.getSessionId(),
                runtimeSessionEpoch,
                guardedCwd,
                attachments,
                effectivePermissionMode,
                currentModel,
                openedFilesJson,
                agentPrompt,
                streaming,
                false,
                resolveEffectiveReasoningEffort("grok", requestedReasoningEffort, state.getReasoningEffort()),
                handler
        ));
    }

    private CompletableFuture<Void> sendToZcode(
            String channelId,
            String input,
            List<ClaudeSession.Attachment> attachments,
            JsonObject openedFilesJson,
            String agentPrompt,
            List<String> fileTagPaths,
            String effectivePermissionMode,
            String requestedReasoningEffort,
            Object expectedTurnOwner
    ) {
        if (zcodeSDKBridge == null) {
            LOG.error("[Lifecycle] sendToZcode called but ZcodeSDKBridge is null");
            callbackFacade.notifyStateChange(false, false, "ZCode bridge not available");
            return CompletableFuture.completedFuture(null);
        }
        ZcodeMessageHandler handler = new ZcodeMessageHandler(state, callbackFacade.getCallbackHandler(),
                expectedTurnOwner);
        Boolean streaming = readStreamingEnabled();
        final String runtimeSessionEpoch = state.getRuntimeSessionEpoch();
        final String currentModel = state.getModel();
        String projectBase = project != null ? project.getBasePath() : null;
        String guardedCwd = com.github.claudecodegui.util.PathUtils.guardWorkingDirectory(
                state.getCwd(), projectBase);
        if (guardedCwd == null) {
            guardedCwd = state.getCwd();
        } else if (state.getCwd() == null || !guardedCwd.equals(state.getCwd())) {
            LOG.warn("[Lifecycle] sendToZcode cwd guard: " + state.getCwd() + " -> " + guardedCwd);
            state.setCwd(guardedCwd);
        }
        LOG.info("[Lifecycle] sendToZcode sessionId=" + (state.getSessionId() != null ? state.getSessionId() : "(new)")
                + ", epoch=" + runtimeSessionEpoch
                + ", cwd=" + guardedCwd
                + ", model=" + currentModel
                + ", fileTags=" + (fileTagPaths != null ? fileTagPaths.size() : 0));

        if (!claimDispatch(expectedTurnOwner)) {
            return CompletableFuture.completedFuture(null);
        }
        return settleFromResult(expectedTurnOwner, zcodeSDKBridge.sendMessage(
                channelId,
                input,
                state.getSessionId(),
                runtimeSessionEpoch,
                guardedCwd,
                attachments,
                effectivePermissionMode,
                currentModel,
                openedFilesJson,
                agentPrompt,
                streaming,
                false,
                resolveEffectiveReasoningEffort("zcode", requestedReasoningEffort, state.getReasoningEffort()),
                handler
        ));
    }

    // Package-private (not private) so the forwarded argument tuple is pinned
    // by a test: swapping the adjacent cwd/requestedCwd positionals must fail
    // there instead of silently inverting the substitution notice.
    CompletableFuture<Void> sendToCliProvider(
            String provider,
            String channelId,
            String input,
            List<ClaudeSession.Attachment> attachments,
            JsonObject openedFilesJson,
            String agentPrompt,
            List<String> fileTagPaths,
            String requestedReasoningEffort,
            String permissionMode
    ) {
        return sendToCliProvider(
                provider, channelId, input, attachments, openedFilesJson,
                agentPrompt, fileTagPaths, requestedReasoningEffort,
                permissionMode, null, Boolean.TRUE.equals(state.getGeminiSandbox()), state.getTurnOwner());
    }

    private CompletableFuture<Void> sendToCliProvider(
            String provider,
            String channelId,
            String input,
            List<ClaudeSession.Attachment> attachments,
            JsonObject openedFilesJson,
            String agentPrompt,
            List<String> fileTagPaths,
            String requestedReasoningEffort,
            String permissionMode,
            String requestedOmpApprovalMode,
            boolean geminiSandbox,
            Object expectedTurnOwner
    ) {
        MarkerCliBridge bridge = cliBridges.get(provider);
        if (bridge == null) {
            MessageCallback missingHandler = createCliMessageHandler(provider, expectedTurnOwner);
            missingHandler.onError("CLI provider not registered: " + provider);
            return CompletableFuture.completedFuture(null);
        }

        // Grok has a dedicated handler (multi-turn assistant ownership + no user-echo
        // dupes). Other CLI providers reuse Codex streaming marker handling.
        MessageCallback handler = createCliMessageHandler(provider, expectedTurnOwner);

        String contextAppend = this.contextService.buildLegacyContextAppend(openedFilesJson, fileTagPaths);
        String finalInput = (input != null ? input : "") + contextAppend;
        if (agentPrompt != null && !agentPrompt.isEmpty()) {
            finalInput = finalInput + "\n\n## Agent Role and Instructions\n\n" + agentPrompt;
            LOG.info("[Agent] ✓ Appending agentPrompt to user message for " + provider
                    + " (length: " + agentPrompt.length() + " chars)");
        }

        String effort = normalizeCliReasoningEffort(
                provider,
                requestedReasoningEffort != null ? requestedReasoningEffort : state.getReasoningEffort()
        );
        String modelForCli = normalizeCliModelForProvider(provider, state.getModel());
        String effectiveMode = permissionMode != null && !permissionMode.isBlank()
                ? permissionMode
                : "default";
        Boolean thinking = readThinkingEnabled();
        // The mode travels with its message, so a later send cannot change it while this
        // one is still starting. A send that states none (Quick Fix) uses the tab's choice.
        String ompApprovalMode = requestedOmpApprovalMode != null
                ? SessionState.normalizeOmpApprovalMode(requestedOmpApprovalMode)
                : state.getOmpApprovalMode();
        int attachmentCount = attachments != null ? attachments.size() : 0;

        // Clamp the workspace to the project base before spawn — the same guard
        // the grok send path applies. A cwd outside the project (or a sentinel)
        // must never reach the CLI as the agent workspace. The PRE-clamp value is
        // forwarded as `requestedCwd` so the Node side can surface a visible
        // substitution notice (AC5) — the clamp itself erases that difference.
        //
        // Scoped to GEMINI only (review loop 3 decision): the clamp + notice are
        // new in Story 1.2, and the sibling CLI providers neither read
        // requestedCwd nor emit the notice — clamping them here would change
        // their behavior silently. A family-wide clamp is a separate follow-up
        // (one fix per PR).
        String projectBase = project != null ? project.getBasePath() : null;
        boolean cwdGuardApplies = PROVIDER_GEMINI.equals(provider);
        String requestedCwd = cwdGuardApplies ? state.getCwd() : null;
        String guardedCwd = cwdGuardApplies ? resolveCliSendCwd(requestedCwd, projectBase) : state.getCwd();
        if (cwdGuardApplies) {
            if (projectBase == null || projectBase.isEmpty()) {
                LOG.warn("[Lifecycle] sendToCli cwd guard (" + provider + "): no project base"
                        + " available; passing raw cwd through: " + guardedCwd);
            } else if (guardedCwd == null || requestedCwd == null || !guardedCwd.equals(requestedCwd)) {
                LOG.warn("[Lifecycle] sendToCli cwd guard (" + provider + "): "
                        + requestedCwd + " -> " + guardedCwd);
                state.setCwd(guardedCwd);
            }
        }

        LOG.info("[Lifecycle] sendToCli provider=" + provider
                + " sessionId=" + (state.getSessionId() != null ? state.getSessionId() : "(new)")
                + ", cwd=" + guardedCwd
                + ", modelRaw=" + state.getModel()
                + ", modelCli=" + (modelForCli != null ? modelForCli : "(config-default)")
                + ", effort=" + effort
                + ", permissionMode=" + effectiveMode
                + ", thinking=" + (thinking == null || thinking)
                + ", attachments=" + attachmentCount);

        boolean piDispatch = PROVIDER_PI.equals(provider) && bridge instanceof PiCliBridge;
        if (!piDispatch && !claimDispatch(expectedTurnOwner)) {
            return CompletableFuture.completedFuture(null);
        }
        if (PROVIDER_GEMINI.equals(provider) && bridge instanceof GeminiCliBridge geminiBridge) {
            GeminiCliBridge.TurnRequest request = new GeminiCliBridge.TurnRequest(
                    channelId,
                    finalInput,
                    state.getSessionId(),
                    state.getRuntimeSessionEpoch(),
                    guardedCwd,
                    modelForCli != null ? modelForCli : "",
                    effort,
                    attachments,
                    effectiveMode,
                    thinking,
                    requestedCwd,
                    geminiSandbox
            );
            return settleFromResult(expectedTurnOwner, geminiBridge.sendMessage(request, handler));
        }
        if (PROVIDER_PI.equals(provider) && bridge instanceof PiCliBridge piBridge) {
            return settleFromResult(expectedTurnOwner, piBridge.sendMessage(
                    channelId,
                    finalInput,
                    state.getSessionId(),
                    guardedCwd,
                    modelForCli != null ? modelForCli : "",
                    effort,
                    attachments,
                    effectiveMode,
                    thinking,
                    state.getRuntimeSessionEpoch(),
                    handler,
                    () -> claimDispatch(expectedTurnOwner)
            ));
        }

        return settleFromResult(expectedTurnOwner, bridge.sendMessage(
                channelId,
                finalInput,
                state.getSessionId(),
                guardedCwd,
                modelForCli != null ? modelForCli : "",
                effort,
                attachments,
                effectiveMode,
                "dsh".equals(provider) ? state.getDshPreset() : null,
                "omp".equals(provider) ? ompApprovalMode : null,
                thinking,
                requestedCwd,
                handler
        ));
    }

    /**
     * Plugin "always thinking" toggle for CLI providers. Same source as the
     * webview toggle: provider settingsConfig first, Claude settings.json as
     * fallback; null lets the daemon apply its default (enabled).
     */
    private Boolean readThinkingEnabled() {
        try {
            CodemossSettingsService settingsService = new CodemossSettingsService();
            Boolean providerLevel = settingsService.getAlwaysThinkingEnabledInActiveProvider();
            if (providerLevel != null) {
                return providerLevel;
            }
            return settingsService.getAlwaysThinkingEnabledFromClaudeSettings();
        } catch (Exception e) {
            LOG.warn("[Thinking] Failed to read thinking config: " + e.getMessage());
        }
        return null;
    }

    /**
     * Workspace a CLI-provider turn runs in: clamped to the project base when
     * one exists, passed through unchanged when it does not (no anchor to clamp
     * to — the raw cwd is kept and the caller logs the degraded guard).
     *
     * <p>Static so the clamp decision is pinned by tests
     * ({@code SessionSendServiceTest}) rather than only observable live.
     */
    static String resolveCliSendCwd(String cwd, String projectBase) {
        String guarded = com.github.claudecodegui.util.PathUtils.guardWorkingDirectory(cwd, projectBase);
        return guarded != null ? guarded : cwd;
    }

    /**
     * Build the marker-stream callback for a CLI provider.
     * Grok uses {@link GrokMessageHandler} so each stream owns a dedicated assistant
     * bubble and ACP user echoes never re-append the send-time user message.
     */
    MessageCallback createCliMessageHandler(String provider, Object expectedTurnOwner) {
        CallbackHandler callbacks = callbackFacade.getCallbackHandler();
        if ("grok".equals(provider)) {
            return new GrokMessageHandler(state, callbacks, new GrokUsageLedger(), expectedTurnOwner);
        }
        if ("zcode".equals(provider)) {
            return new ZcodeMessageHandler(state, callbacks, expectedTurnOwner);
        }
        return new CodexMessageHandler(state, callbacks, null, expectedTurnOwner);
    }

    /**
     * Map the UI effort onto the CLI flag value.
     *
     * <p>OMP accepts every UI level as {@code --thinking}, and an empty result
     * omits the flag so the model keeps the level from OMP's own config. The
     * other CLI providers only know low/medium/high and default to medium.
     */
    static String normalizeCliReasoningEffort(String provider, String effort) {
        String normalized = effort == null ? "" : effort.trim().toLowerCase();
        if ("omp".equals(provider)) {
            return SessionState.isValidReasoningEffort(normalized) ? normalized : "";
        }
        if ("low".equals(normalized) || "medium".equals(normalized) || "high".equals(normalized)) {
            return normalized;
        }
        return "medium";
    }

    /**
     * Map UI model selection to CLI model flag. Returns null to omit the flag
     * (provider CLI uses its own default / config).
     */
    static String normalizeCliModelForProvider(String provider, String model) {
        if (model == null) {
            return null;
        }
        String trimmed = model.trim();
        if (trimmed.isEmpty()) {
            return null;
        }
        String lower = trimmed.toLowerCase();
        if ("__config_default__".equals(lower)
                || "auto".equals(lower)
                || "default".equals(lower)
                || "(default)".equals(lower)
                || "config-default".equals(lower)
                || "config_default".equals(lower)
                || "opencode default".equals(lower)
                || "opencode-default".equals(lower)
                || "dsh-default".equals(lower)) {
            return null;
        }
        // Leftovers after a provider switch without model reset. OpenCode
        // legitimately supports OpenAI models, so gpt-* is only filtered for
        // the other CLI providers. Gemini (agy) is exempt too: its live
        // catalog contains cross-vendor slugs (claude-sonnet-4-6,
        // claude-opus-4-6-thinking, gpt-oss-120b-medium) the user can really
        // pick — stripping them would silently run the CLI default instead of
        // the selected model.
        boolean isGemini = PROVIDER_GEMINI.equals(provider);
        if ((lower.startsWith("claude-") && !isGemini)
                || (lower.startsWith("gpt-") && !"opencode".equals(provider) && !isGemini)) {
            LOG.warn("[" + provider + "] Ignoring non-provider model leftover for CLI: " + trimmed);
            return null;
        }
        if ("grok".equals(provider)) {
            if ("grok".equals(lower) || "default".equals(lower) || "(default)".equals(lower)
                    || "grok-4.5".equals(lower)) {
                LOG.info("[Grok] Normalizing sentinel model id '" + trimmed + "' to default model 'grok-4.6'");
                return "grok-4.6";
            }
        }
        return trimmed;
    }

    /**
     * @deprecated use {@link #normalizeCliModelForProvider(String, String)}
     */
    @Deprecated
    static String normalizeGrokModelForCli(String model) {
        return normalizeCliModelForProvider("grok", model);
    }

    private CompletableFuture<Void> sendToClaude(
            String channelId,
            String input,
            List<ClaudeSession.Attachment> attachments,
            JsonObject openedFilesJson,
            String agentPrompt,
            String effectivePermissionMode,
            String requestedReasoningEffort,
            boolean claudeUltracode,
            String clientMessageId,
            Object expectedTurnOwner
    ) {
        ClaudeMessageHandler handler = new ClaudeMessageHandler(
                project,
                state,
                callbackFacade.getCallbackHandler(),
                messageParser,
                messageMerger,
                gson,
                null,
                expectedTurnOwner,
                clientMessageId
        );

        Boolean streaming = readStreamingEnabled();
        final String runtimeSessionEpoch = state.getRuntimeSessionEpoch();
        final String currentModel = state.getModel();
        LOG.info("[Lifecycle] sendToClaude sessionId=" + (state.getSessionId() != null ? state.getSessionId() : "(new)")
                + ", epoch=" + runtimeSessionEpoch
                + ", cwd=" + state.getCwd()
                + ", model=" + currentModel);

        if (!claimDispatch(expectedTurnOwner)) {
            return CompletableFuture.completedFuture(null);
        }
        return settleFromResult(expectedTurnOwner, claudeSDKBridge.sendMessage(
                        channelId,
                        input,
                        state.getSessionId(),
                        runtimeSessionEpoch,
                        state.getCwd(),
                        attachments,
                        effectivePermissionMode,
                        currentModel,
                        openedFilesJson,
                        agentPrompt,
                        streaming,
                        false,
                        resolveEffectiveReasoningEffort("claude", requestedReasoningEffort, state.getReasoningEffort()),
                        claudeUltracode,
                        handler
                ));
    }

    private boolean readAutoOpenFileEnabled() {
        try {
            String projectPath = project.getBasePath();
            if (projectPath != null) {
                CodemossSettingsService settingsService = new CodemossSettingsService();
                boolean autoOpenFileEnabled = settingsService.getAutoOpenFileEnabled(projectPath);
                LOG.info("[EditorContext] Auto open file enabled: " + autoOpenFileEnabled);
                return autoOpenFileEnabled;
            }
        } catch (Exception e) {
            LOG.warn("[EditorContext] Failed to read autoOpenFileEnabled setting: " + e.getMessage());
        }
        return false;
    }

    private Boolean readStreamingEnabled() {
        Boolean streaming = null;
        try {
            String projectPath = project.getBasePath();
            if (projectPath != null) {
                CodemossSettingsService settingsService = new CodemossSettingsService();
                streaming = settingsService.getStreamingEnabled(projectPath);
                LOG.info("[Streaming] Read streaming config: " + streaming);
            }
        } catch (Exception e) {
            LOG.warn("[Streaming] Failed to read streaming config: " + e.getMessage());
        }
        return streaming;
    }

    private boolean markdownReviewsEnabled() {
        MarkdownReviewService reviews = project == null || project.isDisposed()
                ? null : project.getService(MarkdownReviewService.class);
        return reviews != null && reviews.getConfig().enabled;
    }

    private String getAgentPrompt() {
        try {
            CodemossSettingsService settingsService = new CodemossSettingsService();
            String selectedAgentId = settingsService.getSelectedAgentId();
            LOG.info("[Agent] Checking selected agent ID: " + (selectedAgentId != null ? selectedAgentId : "null"));

            if (selectedAgentId != null && !selectedAgentId.isEmpty()) {
                JsonObject agent = settingsService.getAgent(selectedAgentId);
                if (agent != null && agent.has("prompt") && !agent.get("prompt").isJsonNull()) {
                    String agentPrompt = agent.get("prompt").getAsString();
                    String agentName = agent.has("name") ? agent.get("name").getAsString() : "Unknown";
                    LOG.info("[Agent] ✓ Found agent: " + agentName);
                    LOG.info("[Agent] ✓ Prompt length: " + agentPrompt.length() + " chars");
                    LOG.info("[Agent] ✓ Prompt preview: "
                            + (agentPrompt.length() > 100 ? agentPrompt.substring(0, 100) + "..." : agentPrompt));
                    return agentPrompt;
                }
                LOG.info("[Agent] ✗ Agent found but no prompt configured");
            } else {
                LOG.info("[Agent] ✗ No agent selected");
            }
        } catch (Exception e) {
            LOG.warn("[Agent] ✗ Failed to get agent prompt: " + e.getMessage());
        }
        return null;
    }
}
