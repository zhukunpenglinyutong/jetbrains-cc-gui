package com.github.claudecodegui.provider.pricing;

/**
 * Claude per-model pricing (USD per 1M tokens), with an optional above-200K tier.
 *
 * <p>Resolved for the per-turn message footer by {@link ClaudePricingTable}.
 */
public record ClaudePricing(
        double inputCostPer1M,
        double outputCostPer1M,
        double cacheWriteCostPer1M,
        double cacheReadCostPer1M,
        Double inputCostPer1MAbove200K,
        Double outputCostPer1MAbove200K,
        Double cacheWriteCostPer1MAbove200K,
        Double cacheReadCostPer1MAbove200K
) {

    static final long TIER_THRESHOLD = 200_000;

    public ClaudePricing(double input, double output, double cacheWrite, double cacheRead) {
        this(input, output, cacheWrite, cacheRead, null, null, null, null);
    }

    /**
     * Bill a usage breakdown at this pricing. The above-200K tier applies when the whole
     * request (input + output + cache write + cache read) exceeds {@link #TIER_THRESHOLD}.
     */
    public double costUsd(long inputTokens, long outputTokens, long cacheWriteTokens, long cacheReadTokens) {
        return costUsd(inputTokens, outputTokens, cacheWriteTokens, cacheReadTokens, 0);
    }

    /** One-hour writes are a subset of cache writes and cost twice the base input price. */
    double costUsd(long inputTokens, long outputTokens, long cacheWriteTokens, long cacheReadTokens, long oneHourWrites) {
        long requestTokens = inputTokens + outputTokens + cacheWriteTokens + cacheReadTokens;
        return new BuiltinPrices.Rates(
                rate(requestTokens, inputCostPer1M, inputCostPer1MAbove200K),
                rate(requestTokens, outputCostPer1M, outputCostPer1MAbove200K),
                rate(requestTokens, cacheReadCostPer1M, cacheReadCostPer1MAbove200K),
                rate(requestTokens, cacheWriteCostPer1M, cacheWriteCostPer1MAbove200K)
        ).cost(inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, oneHourWrites);
    }

    private static double rate(long requestTokens, double baseRate, Double tierRate) {
        return requestTokens > TIER_THRESHOLD && tierRate != null ? tierRate : baseRate;
    }
}
