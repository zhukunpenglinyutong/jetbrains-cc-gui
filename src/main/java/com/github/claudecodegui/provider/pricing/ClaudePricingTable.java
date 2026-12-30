package com.github.claudecodegui.provider.pricing;

import com.github.claudecodegui.provider.CustomPricingProvider;
import com.github.claudecodegui.settings.ModelPricing;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;

import java.util.Collection;
import java.util.List;

/** Claude footer pricing using the statistics catalog and optional user overrides. */
public final class ClaudePricingTable {

    public static final String DEFAULT_MODEL = "claude-sonnet-5";

    private static final ClaudePricing DEFAULT_PRICING = new ClaudePricing(3.0, 15.0, 3.75, 0.30);
    private static final ClaudePricing TIERED_SONNET_PRICING = new ClaudePricing(3.0, 15.0, 3.75, 0.30, 6.0, 22.5, 7.5, 0.60);
    private static final ClaudePricing LEGACY_OPUS_PRICING = new ClaudePricing(15.0, 75.0, 18.75, 1.50);

    private ClaudePricingTable() {
    }

    /** Standard built-in or user-configured price, or null for an unknown model. */
    public static ClaudePricing resolve(String model) {
        return resolve(BuiltinPrices.normalize(model), 0, false, customFor(model));
    }

    /** Like {@link #resolve} but falls back to the default model's pricing when nothing matches. */
    public static ClaudePricing resolveOrDefault(String model) {
        ClaudePricing pricing = resolve(model);
        return pricing != null ? pricing : DEFAULT_PRICING;
    }

    private static ModelPricing customFor(String model) {
        return CustomPricingProvider.getInstance().getPricing("claude", model).orElse(null);
    }

    private static ClaudePricing resolve(String id, long prompt, boolean fast, ModelPricing custom) {
        ClaudePricing builtin = builtinFor(id, prompt, fast);
        if (custom == null) {
            return builtin;
        }
        // Partial overrides inherit only this model's own rates.
        return new ClaudePricing(
                custom.inputCostPer1M() != null ? custom.inputCostPer1M() : (builtin != null ? builtin.inputCostPer1M() : 0.0),
                custom.outputCostPer1M() != null ? custom.outputCostPer1M() : (builtin != null ? builtin.outputCostPer1M() : 0.0),
                custom.cacheWriteCostPer1M() != null ? custom.cacheWriteCostPer1M() : (builtin != null ? builtin.cacheWriteCostPer1M() : 0.0),
                custom.cacheReadCostPer1M() != null ? custom.cacheReadCostPer1M() : (builtin != null ? builtin.cacheReadCostPer1M() : 0.0));
    }

    private static ClaudePricing builtinFor(String id, long prompt, boolean fast) {
        if (!id.startsWith("claude-")) {
            return null;
        }
        // Legacy releases absent from the catalog retain their historical rates.
        return switch (id) {
            case "claude-sonnet-4", "claude-sonnet-4-5" -> TIERED_SONNET_PRICING;
            case "claude-opus-4", "claude-opus-4-1" -> LEGACY_OPUS_PRICING;
            case "claude-sonnet-4-7" -> DEFAULT_PRICING;
            default -> {
                BuiltinPrices.Rates rates = BuiltinPrices.get("claude-haiku-4".equals(id) ? "claude-haiku-4-5" : id, prompt, fast);
                yield rates == null ? null : new ClaudePricing(rates.input(), rates.output(), rates.write(), rates.read());
            }
        };
    }

    /** Price aggregate usage when no per-request breakdown is available. */
    public static Double calculateTurnCostUsd(String model, JsonObject usage) {
        return calculateTurnCostUsd(model, usage, List.of());
    }

    /** The SDK's total_cost_usd includes earlier turns. Only use steps reconciled to this result's usage. */
    public static Double calculateTurnCostUsd(String model, JsonObject usage, Collection<JsonObject> requests) {
        String id = BuiltinPrices.normalize(model);
        ModelPricing custom = customFor(model);
        Tokens total = Tokens.from(usage);
        long totalHours = total.hourWrites(usage);
        if (!requests.isEmpty()) {
            Tokens sum = new Tokens(0, 0, 0, 0);
            long hours = 0;
            double cost = 0;
            for (JsonObject request : requests) {
                Tokens tokens = Tokens.from(request);
                sum = sum.plus(tokens);
                long oneHour = tokens.hourWrites(request);
                hours += oneHour;
                Double step = tokens.price(id, custom, request.has("speed") ? request : usage, oneHour);
                if (step == null) {
                    return null;
                }
                cost += step;
            }
            if (total.equals(sum) && (totalHours == 0 || totalHours == hours)) {
                return cost;
            }
        }
        // The same total can represent one expensive prompt or several inexpensive ones.
        if (id.equals("claude-haiku-5-5") && total.prompt() > BuiltinPrices.HAIKU_THRESHOLD && !total.coveredBy(custom)) {
            return null;
        }
        return total.price(id, custom, usage, totalHours);
    }

    private record Tokens(long input, long output, long write, long read) {
        static Tokens from(JsonObject usage) {
            JsonElement reads = usage.get("cache_read_input_tokens");
            return new Tokens(count(usage, "input_tokens"), count(usage, "output_tokens"), count(usage, "cache_creation_input_tokens"),
                    count(usage, reads == null || reads.isJsonNull() ? "cached_input_tokens" : "cache_read_input_tokens"));
        }

        private static long count(JsonObject usage, String key) {
            JsonElement value = usage.get(key);
            return value == null || value.isJsonNull() ? 0 : Math.max(0, value.getAsLong());
        }

        long prompt() {
            return input + write + read;
        }

        Tokens plus(Tokens other) {
            return new Tokens(input + other.input, output + other.output, write + other.write, read + other.read);
        }

        boolean coveredBy(ModelPricing custom) {
            return custom != null && (input == 0 || custom.inputCostPer1M() != null) && (output == 0 || custom.outputCostPer1M() != null)
                    && (read == 0 || custom.cacheReadCostPer1M() != null) && (write == 0 || custom.cacheWriteCostPer1M() != null);
        }

        long hourWrites(JsonObject usage) {
            if (usage.get("cache_creation") instanceof JsonObject creation
                    && creation.get("ephemeral_1h_input_tokens") instanceof JsonPrimitive value && value.isNumber()) {
                return Math.min(write, Math.max(0, value.getAsLong()));
            }
            return 0;
        }

        Double price(String id, ModelPricing custom, JsonObject usage, long hour) {
            String served = usage.get("speed") instanceof JsonPrimitive value ? value.getAsString() : "";
            if ("standard".equals(served) && id.endsWith("-fast")) {
                id = id.substring(0, id.length() - "-fast".length());
            }
            ClaudePricing pricing = resolve(id, prompt(), "fast".equals(served), custom);
            if (pricing == null) {
                return null;
            }
            boolean customWrite = custom != null && custom.cacheWriteCostPer1M() != null;
            return pricing.costUsd(input, output, write, read, customWrite ? 0 : hour);
        }
    }
}
