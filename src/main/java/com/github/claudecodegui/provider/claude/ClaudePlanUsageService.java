package com.github.claudecodegui.provider.claude;

import com.github.claudecodegui.provider.claude.usage.RelayUsageEnv;
import com.github.claudecodegui.provider.claude.usage.RelayUsageJson;
import com.github.claudecodegui.provider.claude.usage.RelayUsageRegistry;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.github.claudecodegui.settings.ProviderManager;
import com.github.claudecodegui.settings.SessionSupplierCatalog;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.intellij.openapi.diagnostic.Logger;

import java.net.URI;
import java.time.Instant;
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

    /** Last rate_limit_event snapshot (real Anthropic). Null until the first event arrives. */
    private static volatile JsonObject cachedRateLimit;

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
            JsonObject payload = buildCapacityPayload(rateLimitInfo);
            if (payload != null) {
                cachedRateLimit = payload;
            }
        } catch (Exception e) {
            LOG.warn("Failed to cache Claude rate_limit_event: " + e.getMessage());
        }
    }

    /**
     * Resolve the plan-usage payload for the webview poll. Delegates to the
     * relay vendor registry (cache + probe + stale policy inside); when no
     * vendor matches or every probe path fails, falls back to the cached
     * rate_limit snapshot (real Anthropic). Final fallback is an unavailable
     * marker.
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
        try {
            JsonObject settings = relaySettingsFor(settingsService, supplierId);
            if (settings != null) {
                JsonObject relay = RelayUsageRegistry.resolve(settings, nowMs);
                if (relay != null) {
                    return relay;
                }
                // A provider with its own route: the cached snapshot belongs to the
                // Claude subscription, so showing it here would mislabel the usage.
                if (routesAwayFromAnthropic(RelayUsageEnv.from(settings).baseUrl())) {
                    return unavailable("Usage unavailable for this provider");
                }
            }
        } catch (Exception e) {
            LOG.warn("Claude plan-usage resolve failed, falling back to rate_limit cache: " + e.getMessage());
        }
        JsonObject cached = cachedRateLimit;
        // The snapshot only changes when the CLI emits another rate_limit_event, so
        // once its window has reset the figure describes a window that is over.
        // Report unavailable until the next event instead of showing it as current.
        if (cached != null && !hasWindowReset(cached, nowMs)) {
            return cached.deepCopy();
        }
        return unavailable("Claude usage unavailable");
    }

    /**
     * Settings whose relay vendor describes this conversation's balance. CLI login talks to
     * Anthropic directly, so the global provider's relay must not be probed for it.
     */
    static JsonObject relaySettingsFor(CodemossSettingsService settingsService, String supplierId) throws java.io.IOException {
        if (settingsService == null || ProviderManager.CLI_LOGIN_PROVIDER_ID.equals(supplierId)) {
            return null;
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
        cachedRateLimit = null;
    }

    private static boolean hasWindowReset(JsonObject payload, long nowMs) {
        String resetAt = RelayUsageJson.asString(payload, "reset_at");
        if (resetAt == null) {
            return false;
        }
        try {
            return Instant.parse(resetAt).toEpochMilli() <= nowMs;
        } catch (RuntimeException e) {
            return false;
        }
    }

    // ===== real Anthropic rate_limit_event =====

    static JsonObject buildCapacityPayload(JsonObject rateLimitInfo) {
        // Newer CLIs report per-window utilization only under unifiedWindows
        // (five_hour / seven_day); the top-level utilization is then absent.
        JsonObject unified = RelayUsageJson.asObject(rateLimitInfo, "unifiedWindows");
        if (unified != null) {
            JsonObject fromWindows = buildUnifiedWindowsPayload(unified, rateLimitInfo);
            if (fromWindows != null) {
                return fromWindows;
            }
        }
        Double utilization = RelayUsageJson.asDouble(rateLimitInfo, "utilization");
        if (utilization == null || !Double.isFinite(utilization)) {
            return null;
        }
        double pct = utilizationToPct(utilization);

        // resetsAt is unix epoch SECONDS in the CLI schema (the CLI computes
        // `resetsAt - Date.now()/1000`), not millis — convert before use.
        Long resetsAtMs = RelayUsageJson.asEpochMs(rateLimitInfo, "resetsAt", "resets_at", "resetAt");
        String resetAt = resetsAtMs != null ? RelayUsageJson.epochMsToIso(resetsAtMs) : null;
        String periodType = periodTypeFromRateLimit(rateLimitInfo, resetsAtMs);

        JsonObject window = new JsonObject();
        window.addProperty("id", periodType);
        window.addProperty("used_pct", pct);
        if (resetAt != null) {
            window.addProperty("reset_at", resetAt);
        }
        window.addProperty("period_type", periodType);
        JsonArray windows = new JsonArray();
        windows.add(window);

        JsonObject out = new JsonObject();
        out.addProperty("ok", true);
        out.addProperty("present", true);
        out.addProperty("provider", "claude");
        out.addProperty("source", "sdk-rate-limit");
        out.addProperty("capacity_pct", pct);
        if (resetAt != null) {
            out.addProperty("reset_at", resetAt);
        }
        out.addProperty("period_type", periodType);
        out.add("windows", windows);
        String status = RelayUsageJson.asString(rateLimitInfo, "status");
        if (status != null) {
            out.addProperty("rate_limit_status", status);
        }
        return out;
    }

    /**
     * Payload from {@code rate_limit_info.unifiedWindows} (Claude Code 2.1.33x+):
     * one window per known key, the 5h one binding when present. Null when no
     * window carries a finite utilization.
     */
    static JsonObject buildUnifiedWindowsPayload(JsonObject unified, JsonObject rateLimitInfo) {
        List<JsonObject> windows = new ArrayList<>();
        addUnifiedWindow(windows, unified, "five_hour", "5h");
        addUnifiedWindow(windows, unified, "seven_day", "7d");
        JsonObject out = RelayUsageJson.capacityPayload("sdk-rate-limit", windows, null);
        if (out == null) {
            return null;
        }
        // hasWindowReset reads the top-level reset_at: take it from the binding window.
        String binding = out.get("period_type").getAsString();
        windows.stream()
                .filter(w -> binding.equals(w.get("id").getAsString()) && w.has("reset_at"))
                .findFirst()
                .ifPresent(w -> out.add("reset_at", w.get("reset_at")));
        String status = RelayUsageJson.asString(rateLimitInfo, "status");
        if (status != null) {
            out.addProperty("rate_limit_status", status);
        }
        return out;
    }

    private static void addUnifiedWindow(List<JsonObject> windows, JsonObject unified, String key, String id) {
        JsonObject w = RelayUsageJson.asObject(unified, key);
        Double utilization = w == null ? null : RelayUsageJson.asDouble(w, "utilization");
        if (utilization == null || !Double.isFinite(utilization)) {
            return;
        }
        windows.add(RelayUsageJson.window(id, utilizationToPct(utilization),
                RelayUsageJson.asEpochMs(w, "resetsAt", "resets_at")));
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

    static JsonObject unavailable(String message) {
        JsonObject out = new JsonObject();
        out.addProperty("present", false);
        out.addProperty("unavailable", true);
        out.addProperty("provider", "claude");
        out.addProperty("message", message);
        return out;
    }

}
