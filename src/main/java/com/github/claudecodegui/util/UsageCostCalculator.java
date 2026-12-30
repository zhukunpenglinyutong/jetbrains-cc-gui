package com.github.claudecodegui.util;

import com.github.claudecodegui.provider.pricing.ClaudePricingTable;
import com.github.claudecodegui.provider.pricing.CodexPricingTable;
import com.google.gson.JsonObject;

/** Estimate normalized usage. Unknown prices are omitted from the message footer. */
public final class UsageCostCalculator {
    private UsageCostCalculator() {}

    /** Codex callers with multiple requests must price each separately before summing. */
    public static Double calculateTurnCostUsd(String provider, JsonObject usage, String model) {
        if (usage == null) {
            return null;
        }
        if (!"codex".equalsIgnoreCase(provider)) {
            return ClaudePricingTable.calculateTurnCostUsd(model, usage);
        }
        return CodexPricingTable.requestCost(model,
                readLong(usage, "input_tokens"), readLong(usage, "output_tokens"),
                readLong(usage, "cache_read_input_tokens", "cached_input_tokens"),
                readLong(usage, "cache_creation_input_tokens", "cache_write_input_tokens"),
                Boolean.TRUE.equals(servedFast(usage)));
    }

    /** An explicit standard (or null) tier overrides a requested Fast tier. */
    public static Boolean servedFast(JsonObject usage) {
        for (String key : new String[]{"service_tier", "serviceTier"}) {
            if (usage.has(key)) {
                var tier = usage.get(key);
                return tier.isJsonPrimitive() && ("fast".equalsIgnoreCase(tier.getAsString())
                        || "priority".equalsIgnoreCase(tier.getAsString()));
            }
        }
        return null;
    }

    private static long readLong(JsonObject json, String... keys) {
        for (String key : keys) {
            if (json.has(key) && !json.get(key).isJsonNull()) {
                return Math.max(0, json.get(key).getAsLong());
            }
        }
        return 0;
    }
}
