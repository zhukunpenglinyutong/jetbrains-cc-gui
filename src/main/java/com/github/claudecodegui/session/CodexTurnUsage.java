package com.github.claudecodegui.session;

import com.github.claudecodegui.provider.pricing.CodexPricingTable;
import com.github.claudecodegui.util.UsageCostCalculator;
import com.google.gson.JsonObject;

import java.util.ArrayList;
import java.util.List;

/** Keep only per-call counters and tiers until the app server confirms the final usage. */
final class CodexTurnUsage {
    private final String model;
    private final boolean requestedFast;
    private final List<Call> calls = new ArrayList<>();
    private Tokens total = Tokens.ZERO;
    private Double cost = 0d;
    private Boolean confirmedTier;

    CodexTurnUsage(String model, String requestedTier) {
        this.model = model;
        requestedFast = isFast(requestedTier);
    }

    private static boolean isFast(String tier) {
        return "fast".equalsIgnoreCase(tier) || "priority".equalsIgnoreCase(tier);
    }

    JsonObject update(JsonObject result) {
        JsonObject usage = result.getAsJsonObject("usage");
        Tokens current = Tokens.from(usage);
        var tier = result.get("requested_service_tier");
        boolean requested = tier != null && tier.isJsonPrimitive() ? isFast(tier.getAsString()) : requestedFast;
        Boolean served = UsageCostCalculator.servedFast(result);
        if (served == null) {
            served = UsageCostCalculator.servedFast(usage);
        }
        Tokens last = result.get("last_token_usage") instanceof JsonObject request ? Tokens.from(request) : null;
        if (last != null && total.plus(last).equals(current)) {
            Call call = new Call(last, served, requested, false);
            calls.add(call);
            cost = add(cost, call.price(model, null));
        } else if (!calls.isEmpty() && last != null && total.equals(current) && served != null) {
            int index = calls.size() - 1;
            Call previous = calls.get(index);
            if (!previous.aggregate && previous.tokens.equals(last) && !served.equals(previous.served)) {
                calls.set(index, new Call(last, served, previous.requested, false));
                reprice();
            }
        } else if (!calls.isEmpty() && last == null && total.samePrompt(current)) {
            // Terminal corrections can change the output or confirm a fallback after stream_end.
            if (current.output != total.output || served != null) {
                if (served != null) {
                    confirmedTier = served;
                }
                correctLast(current.output - total.output);
            }
        } else if (!current.equals(total) || calls.isEmpty()) {
            // A missing snapshot means the aggregate may span several independent requests.
            calls.clear();
            Call aggregate = new Call(current, served, requested, true);
            calls.add(aggregate);
            cost = aggregate.price(model, null);
        }
        total = current;
        return total.normalized();
    }

    private void correctLast(long outputDelta) {
        int index = calls.size() - 1;
        Call last = calls.get(index);
        Tokens t = last.tokens;
        if (t.output + outputDelta < 0) {
            calls.clear();
            cost = null;
            return;
        }
        Tokens corrected = new Tokens(t.input, t.output + outputDelta, t.read, t.write);
        calls.set(index, new Call(corrected, last.served, last.requested, last.aggregate));
        reprice();
    }

    private void reprice() {
        cost = 0d;
        for (Call call : calls) {
            cost = add(cost, call.price(model, confirmedTier));
        }
    }

    private static Double add(Double total, Double step) {
        return total == null || step == null ? null : total + step;
    }

    private record Call(Tokens tokens, Boolean served, boolean requested, boolean aggregate) {
        Double price(String model, Boolean confirmedTurnTier) {
            boolean fast = served != null ? served : confirmedTurnTier != null ? confirmedTurnTier : requested;
            return aggregate
                    ? CodexPricingTable.aggregateCost(model, tokens.fresh(), tokens.output, tokens.read, tokens.write, fast)
                    : CodexPricingTable.requestCost(model, tokens.fresh(), tokens.output, tokens.read, tokens.write, fast);
        }
    }

    Double costUsd() {
        return cost;
    }

    // Codex includes cache reads and writes in input. The webview expects disjoint counts.
    private record Tokens(long input, long output, long read, long write) {
        private static final Tokens ZERO = new Tokens(0, 0, 0, 0);

        static Tokens from(JsonObject usage) {
            return new Tokens(count(usage, "input_tokens"), count(usage, "output_tokens"),
                    count(usage, "cache_read_input_tokens", "cached_input_tokens"),
                    count(usage, "cache_write_input_tokens", "cache_creation_input_tokens"));
        }

        private static long count(JsonObject usage, String... keys) {
            for (String key : keys) {
                if (usage.has(key) && !usage.get(key).isJsonNull()) {
                    return Math.max(0, usage.get(key).getAsLong());
                }
            }
            return 0;
        }

        Tokens plus(Tokens other) {
            return new Tokens(input + other.input, output + other.output, read + other.read, write + other.write);
        }

        long fresh() {
            return Math.max(0, input - read - write);
        }

        boolean samePrompt(Tokens other) {
            return input == other.input && read == other.read && write == other.write;
        }

        JsonObject normalized() {
            JsonObject usage = new JsonObject();
            usage.addProperty("input_tokens", fresh());
            usage.addProperty("output_tokens", output);
            usage.addProperty("cache_read_input_tokens", read);
            usage.addProperty("cache_creation_input_tokens", write);
            return usage;
        }
    }
}
