package com.github.claudecodegui.provider.pricing;

import com.github.claudecodegui.provider.CustomPricingProvider;
import com.github.claudecodegui.provider.pricing.BuiltinPrices.Rates;

/** Codex API estimates with exact user overrides taking precedence over built-in rates. */
public final class CodexPricingTable {
    public static final String DEFAULT_MODEL = "gpt-5.1";

    private CodexPricingTable() {}

    /** Resolve the standard input, output and cache-read prices, or null for an unknown model. */
    public static CodexPricing resolve(String model) {
        return standard(rates(model, 0, false));
    }

    /** Fall back to the default model's built-in rates if no price matches. */
    public static CodexPricing resolveOrDefault(String model) {
        CodexPricing pricing = resolve(model);
        return pricing != null ? pricing : standard(BuiltinPrices.get(DEFAULT_MODEL));
    }

    private static CodexPricing standard(Rates rates) {
        return rates == null ? null : new CodexPricing(rates.input(), rates.output(), rates.read());
    }

    /** Each token belongs to exactly one category. Only the input side determines the context tier. */
    public static Double requestCost(String model, long input, long output, long read, long write, boolean fast) {
        Rates rates = rates(model, input + read + write, fast);
        return rates == null ? null : rates.cost(input, output, read, write, 0);
    }

    /** A combined total is usable if no possible request split changes the amount. */
    public static Double aggregateCost(String model, long input, long output, long read, long write, boolean fast) {
        Double cost = requestCost(model, input, output, read, write, fast);
        if (cost != null && BuiltinPrices.ambiguousContext(model, input + read + write)) {
            Rates shortRates = rates(model, 0, fast);
            if (shortRates == null || !cost.equals(shortRates.cost(input, output, read, write, 0))) {
                return null;
            }
        }
        return cost;
    }

    private static Rates rates(String model, long prompt, boolean fast) {
        String key = BuiltinPrices.normalize(model);
        Rates base = key.startsWith("gpt-") ? BuiltinPrices.get(key, prompt, fast) : null;
        var custom = CustomPricingProvider.getInstance().getPricing("codex", model).orElse(null);
        if (custom == null) {
            return base;
        }
        // Never multiply an explicit provider price by an OpenAI surcharge.
        double input = custom.inputCostPer1M() != null ? custom.inputCostPer1M() : base == null ? 0 : base.input();
        double output = custom.outputCostPer1M() != null ? custom.outputCostPer1M() : base == null ? 0 : base.output();
        double read = custom.cacheReadCostPer1M() != null ? custom.cacheReadCostPer1M() : base == null ? 0 : base.read();
        Double write = custom.cacheWriteCostPer1M();
        if (write == null) {
            write = base != null && base.write() != null ? base.write() : input;
        }
        return new Rates(input, output, read, write);
    }
}
