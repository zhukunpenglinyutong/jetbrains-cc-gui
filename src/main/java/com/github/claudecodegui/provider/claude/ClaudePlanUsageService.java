package com.github.claudecodegui.provider.claude;

import com.github.claudecodegui.provider.claude.usage.RelayUsageJson;
import com.github.claudecodegui.provider.claude.usage.RelayUsageRegistry;
import com.github.claudecodegui.settings.ClaudeSettingsSyncPlan;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.github.claudecodegui.settings.ProviderManager;
import com.github.claudecodegui.settings.SessionSupplierCatalog;
import com.google.gson.JsonObject;
import com.intellij.openapi.diagnostic.Logger;

import java.net.URI;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Claude plan-usage snapshot builder + resolver.
 *
 * <p>Feeds the shared ContextBar plan-usage indicator with capacity and billing windows.
 *
 * <p>Two data sources, picked by backend:
 * <ul>
 *   <li><b>Relay vendors</b> (z.ai/bigmodel.cn, MiniMax Coding Plan, Kimi For
 *       Coding): {@link RelayUsageRegistry} matches the {@code ANTHROPIC_BASE_URL}
 *       host against the registered vendors and probes their usage API — see
 *       the {@code provider.claude.usage} package.</li>
 *   <li><b>Real Anthropic (OAuth subscription):</b> the SDK emits
 *       {@code rate_limit_event} ({@code rate_limit_info: {status, resetsAt, utilization}})
 *       during turns; {@link com.github.claudecodegui.session.ClaudeMessageHandler}
 *       caches it via {@link #cacheRateLimitInfo(JsonObject)}.</li>
 * </ul>
 *
 * <p>The webview polls {@code get_claude_plan_usage} (~every 120s, like Gemini).
 */
public final class ClaudePlanUsageService {

    private static final Logger LOG = Logger.getInstance(ClaudePlanUsageService.class);

    private record RateWindow(String id, double usedPct, Long resetMs, String status, long expiresMs) {
        // A reading with no reported reset cannot outlive the period in which we received it.
        // Keep that upper bound internal: it is not a known reset time for the tooltip.
        RateWindow(String id, double usedPct, Long resetMs, String status) {
            this(id, usedPct, resetMs, status, resetMs != null ? resetMs : System.currentTimeMillis()
                    + ("5h".equals(id) ? Duration.ofHours(5) : Duration.ofDays(7)).toMillis());
        }
    }

    /** Immutable snapshot of the latest SDK event, shared by Claude subscription polls. */
    private static volatile List<RateWindow> cachedRateLimit = List.of();

    private ClaudePlanUsageService() {
    }

    /**
     * Cache a {@code rate_limit_event} snapshot from the SDK stream (real Anthropic).
     * Called by {@code ClaudeMessageHandler.handleRateLimit}.
     */
    public static void cacheRateLimitInfo(JsonObject rateLimitInfo) {
        if (rateLimitInfo == null) {
            return;
        }
        try {
            List<RateWindow> windows = rateWindows(rateLimitInfo);
            if (!windows.isEmpty()) {
                cachedRateLimit = windows;
            }
        } catch (Exception e) {
            LOG.warn("Failed to cache Claude rate_limit_event: " + e.getMessage());
        }
    }

    /**
     * Resolve the active supplier's own balance first. Only a Claude subscription
     * can use the SDK snapshot when no relay balance is available.
     *
     * <p>The settings service is passed in by the caller (which holds a long-lived
     * instance) — constructing a fresh {@code CodemossSettingsService} per poll would
     * rebuild its whole manager graph every 120s. Settings are still re-read from
     * disk on each call, so edits to {@code settings.json} are picked up.
     */
    public static JsonObject resolvePlanUsagePayload(CodemossSettingsService settingsService) {
        return resolvePlanUsagePayload(settingsService, null, System.currentTimeMillis());
    }

    /** Same as above, for the supplier the conversation is bound to (null = global settings). */
    public static JsonObject resolvePlanUsagePayload(CodemossSettingsService settingsService, String supplierId) {
        return resolvePlanUsagePayload(settingsService, supplierId, System.currentTimeMillis());
    }

    static JsonObject resolvePlanUsagePayload(CodemossSettingsService settingsService, long nowMs) {
        return resolvePlanUsagePayload(settingsService, null, nowMs);
    }

    static JsonObject resolvePlanUsagePayload(CodemossSettingsService settingsService, String supplierId, long nowMs) {
        if (ProviderManager.CLI_LOGIN_PROVIDER_ID.equals(supplierId) || (settingsService == null && supplierId == null)) {
            return subscriptionUsage(nowMs);
        }
        try {
            JsonObject settings = relaySettingsFor(settingsService, supplierId);
            if (settings == null) {
                return unavailable();
            }
            JsonObject env = RelayUsageJson.asObject(settings, "env");
            if ((settings.has("env") && env == null) || ClaudeSettingsSyncPlan.usesCloudProvider(env)) {
                return unavailable();
            }
            JsonObject relay = RelayUsageRegistry.resolve(settings, nowMs);
            if (relay != null) {
                return relay;
            }
            // A managed supplier (including a deleted binding) never owns the CLI subscription.
            if (supplierId != null && !ProviderManager.LOCAL_SETTINGS_PROVIDER_ID.equals(supplierId)) {
                return unavailable();
            }
            if (routesAwayFromAnthropic(RelayUsageJson.asString(env, "ANTHROPIC_BASE_URL"))
                    || hasCredential(env, "ANTHROPIC_AUTH_TOKEN") || hasCredential(env, "ANTHROPIC_API_KEY")
                    || hasCredential(settings, "apiKeyHelper")) {
                return unavailable();
            }
            return subscriptionUsage(nowMs);
        } catch (Exception e) {
            LOG.warn("Could not resolve Claude usage settings: " + e.getClass().getSimpleName());
            return unavailable();
        }
    }

    private static boolean hasCredential(JsonObject settings, String key) {
        return settings != null && settings.has(key) && !settings.get(key).isJsonNull()
                && (!settings.get(key).isJsonPrimitive() || !settings.get(key).getAsString().isBlank());
    }

    private static JsonObject subscriptionUsage(long nowMs) {
        JsonObject payload = capacityPayload(cachedRateLimit, nowMs);
        return payload != null ? payload : unavailable();
    }

    /** CLI login is independent of the global settings file and its relay credentials. */
    static JsonObject relaySettingsFor(CodemossSettingsService settingsService, String supplierId) throws java.io.IOException {
        if (settingsService == null || ProviderManager.CLI_LOGIN_PROVIDER_ID.equals(supplierId)) {
            return null;
        }
        if (supplierId == null || ProviderManager.LOCAL_SETTINGS_PROVIDER_ID.equals(supplierId)) {
            return settingsService.readClaudeSettingsStrict();
        }
        return SessionSupplierCatalog.claudeSettings(settingsService, supplierId);
    }

    /** True for a base URL that points somewhere other than Anthropic's own API. */
    static boolean routesAwayFromAnthropic(String baseUrl) {
        if (baseUrl == null || baseUrl.isBlank()) {
            return false;
        }
        try {
            String host = URI.create(baseUrl.trim()).getHost();
            if (host == null) {
                return true;
            }
            host = host.toLowerCase(Locale.ROOT);
            return !(host.equals("anthropic.com") || host.endsWith(".anthropic.com"));
        } catch (RuntimeException e) {
            return true;
        }
    }

    /**
     * Drop the cached rate_limit snapshot. Called when the active Claude provider
     * changes: the snapshot belongs to the previous account and must not linger
     * until the new one emits its own event.
     */
    public static void clearRateLimitCache() {
        cachedRateLimit = List.of();
    }

    // ===== real Anthropic rate_limit_event =====

    @org.jetbrains.annotations.TestOnly
    static JsonObject buildCapacityPayload(JsonObject rateLimitInfo) {
        return capacityPayload(rateWindows(rateLimitInfo), Long.MIN_VALUE);
    }

    private static List<RateWindow> rateWindows(JsonObject info) {
        JsonObject unified = RelayUsageJson.asObject(info, "unifiedWindows");
        Long resetMs = RelayUsageJson.asEpochMs(info, "resetsAt", "resets_at", "resetAt");
        String status = RelayUsageJson.asString(info, "status");
        if (unified != null) {
            List<RateWindow> windows = new ArrayList<>(2);
            String type = RelayUsageJson.asString(info, "rateLimitType", "rate_limit_type");
            for (String key : List.of("five_hour", "seven_day")) {
                JsonObject window = RelayUsageJson.asObject(unified, key);
                Double utilization = RelayUsageJson.asDouble(window, "utilization");
                if (utilization == null || !Double.isFinite(utilization)) {
                    continue;
                }
                Long reset = RelayUsageJson.asEpochMs(window, "resetsAt", "resets_at", "resetAt");
                String windowStatus = RelayUsageJson.asString(window, "status");
                // Only the explicitly named window can inherit the event's reset and status.
                if (key.equals(type)) {
                    reset = reset != null ? reset : resetMs;
                    windowStatus = windowStatus != null ? windowStatus : status;
                }
                windows.add(new RateWindow("five_hour".equals(key) ? "5h" : "7d",
                        utilizationToPct(utilization), reset, windowStatus));
            }
            if (!windows.isEmpty()) {
                return List.copyOf(windows);
            }
        }
        // Legacy events report a single top-level utilization.
        Double utilization = RelayUsageJson.asDouble(info, "utilization");
        if (utilization == null || !Double.isFinite(utilization)) {
            return List.of();
        }
        return List.of(new RateWindow(periodTypeFromRateLimit(info, resetMs), utilizationToPct(utilization), resetMs, status));
    }

    /** Rebind on every poll so an expired window cannot hide or warn on behalf of a live one. */
    private static JsonObject capacityPayload(List<RateWindow> snapshot, long nowMs) {
        List<JsonObject> windows = new ArrayList<>(snapshot.size());
        RateWindow binding = null;
        for (RateWindow window : snapshot) {
            if (window.expiresMs() <= nowMs) {
                continue;
            }
            // rateWindows orders the 5h window first, matching RelayUsageJson.capacityPayload.
            if (binding == null) {
                binding = window;
            }
            windows.add(RelayUsageJson.window(window.id(), window.usedPct(), window.resetMs()));
        }
        if (binding == null) {
            return null;
        }
        JsonObject out = RelayUsageJson.capacityPayload("sdk-rate-limit", windows, null);
        if (binding.resetMs() != null) {
            out.addProperty("reset_at", RelayUsageJson.epochMsToIso(binding.resetMs()));
        }
        if (binding.status() != null) {
            out.addProperty("rate_limit_status", binding.status());
        }
        return out;
    }

    /**
     * The CLI documents utilization as a fraction of the window (0-1, and
     * exceeding 1 when over capacity). The <= 10 guard only protects against a
     * hypothetical already-percent payload (0-100) from being scaled twice.
     */
    static double utilizationToPct(double utilization) {
        return RelayUsageJson.clampPct(utilization <= 10.0 ? utilization * 100.0 : utilization);
    }

    /**
     * Window classification prefers the CLI-provided {@code rateLimitType}
     * ({@code five_hour} / {@code seven_day} / {@code seven_day_sonnet} / …) over
     * the reset-delta heuristic, which only survives as a fallback.
     */
    static String periodTypeFromRateLimit(JsonObject rateLimitInfo, Long resetsAtMs) {
        String type = RelayUsageJson.asString(rateLimitInfo, "rateLimitType");
        if (type == null) {
            type = RelayUsageJson.asString(rateLimitInfo, "rate_limit_type");
        }
        if (type != null) {
            if (type.startsWith("five_hour")) {
                return "5h";
            }
            if (type.startsWith("seven_day")) {
                return "7d";
            }
        }
        return resetsAtMs != null ? periodTypeFromResetMs(resetsAtMs) : "5h";
    }

    static String periodTypeFromResetMs(long resetsAtMs) {
        long deltaMs = resetsAtMs - System.currentTimeMillis();
        if (deltaMs <= 6L * 60 * 60 * 1000) {
            return "5h";
        }
        return "7d";
    }

    private static JsonObject unavailable() {
        JsonObject out = new JsonObject();
        out.addProperty("present", false);
        out.addProperty("unavailable", true);
        out.addProperty("provider", "claude");
        return out;
    }

}
