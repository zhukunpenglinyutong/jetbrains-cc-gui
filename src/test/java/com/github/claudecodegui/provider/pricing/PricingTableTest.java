package com.github.claudecodegui.provider.pricing;

import com.github.claudecodegui.provider.CustomPricingProvider;
import org.junit.After;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;

/**
 * Contract tests for the shared pricing tables that back both Usage Statistics and the
 * per-turn footer. {@code resolve} stays silent (null) for unknown models; {@code resolveOrDefault}
 * always returns a price.
 */
public class PricingTableTest {
    @Rule public TemporaryFolder temp = new TemporaryFolder();

    @Before
    public void isolatePricing() {
        CustomPricingProvider.setInstanceForTests(CustomPricingProvider.createForTests(temp.getRoot().toPath().resolve("config.json")));
    }

    @After
    public void resetPricing() {
        CustomPricingProvider.setInstanceForTests(null);
    }

    @Test
    public void fableDatesCannotBeMistakenForMinorVersions() {
        ClaudePricing base = ClaudePricingTable.resolve("claude-fable-5");
        assertEquals(base, ClaudePricingTable.resolve("claude-fable-5-20261101"));
        assertEquals(base, ClaudePricingTable.resolve("claude-fable-5-2026-11-01[1m]"));
        assertEquals(base, ClaudePricingTable.resolve("us.anthropic.claude-fable-5-20261101-v1:0"));
        assertEquals(new ClaudePricing(16, 80, 20, 0.4), ClaudePricingTable.resolve("claude-fable-5.2-fast"));
        assertEquals(new ClaudePricing(16, 80, 20, 0.4), ClaudePricingTable.resolve("claude-fable-5-2-fast[1m]"));
    }

    @Test
    public void codexUsesWholeModelNamesAfterRemovingRoutesAndDates() {
        assertCodex("openai/GPT-5.5", 5, 30, 0.5);
        assertCodex("gpt-5.5-pro", 30, 180, 30);
        assertCodex("gpt-5.2-pro", 21, 168, 21);
        assertEquals(CodexPricingTable.resolve("gpt-6.2-sol"), CodexPricingTable.resolve("gpt-6.2-sol-20261201-high"));
        assertNull(CodexPricingTable.resolve("gpt-5.5-unknown"));
        assertNull(CodexPricingTable.resolve("gpt-6.99"));
        assertNull(CodexPricingTable.resolve("claude-fable-5"));
    }

    @Test
    public void claudeResolveReturnsNullForUnknownButDefaultOtherwise() {
        assertNull(ClaudePricingTable.resolve("custom-claude-without-pricing"));
        assertNull(ClaudePricingTable.resolve(null));
        // resolveOrDefault falls back to the default-model pricing (sonnet-4-6).
        assertNotNull(ClaudePricingTable.resolveOrDefault("custom-claude-without-pricing"));
        assertEquals(3.0, ClaudePricingTable.resolveOrDefault("totally-unknown").inputCostPer1M(), 1e-9);
    }

    @Test
    public void claudeNormalizesCaseAndProviderPrefix() {
        // Upper-case and a provider route prefix both normalize to claude-opus-4-8 (opus 4.5 tier).
        assertEquals(5.0, ClaudePricingTable.resolve("anthropic/CLAUDE-OPUS-5").inputCostPer1M(), 1e-9);
        assertEquals(5.0, ClaudePricingTable.resolve("anthropic/CLAUDE-OPUS-4-8").inputCostPer1M(), 1e-9);
        assertEquals(3.0, ClaudePricingTable.resolve("anthropic/CLAUDE-SONNET-4-7").inputCostPer1M(), 1e-9);
    }

    @Test
    public void claudePointReleasesOutrankBareModelPrefixes() {
        for (String minor : new String[]{"5", "6"}) {
            String opus = "claude-opus-5-" + minor;
            String sonnet = "claude-sonnet-5-" + minor;
            assertEquals(new ClaudePricing(4.0, 20.0, 5.0, 0.20), ClaudePricingTable.resolve(opus));
            assertEquals(new ClaudePricing(2.0, 10.0, 2.5, 0.10), ClaudePricingTable.resolve(sonnet));
            assertEquals(ClaudePricingTable.resolve(opus), ClaudePricingTable.resolve(opus + "-2026-03-01"));
            assertEquals(ClaudePricingTable.resolve(sonnet), ClaudePricingTable.resolve(sonnet + "[1m]"));
        }
        assertEquals(5.0, ClaudePricingTable.resolve("claude-opus-5").inputCostPer1M(), 1e-9);
        assertEquals(new ClaudePricing(2.0, 10.0, 2.5, 0.20), ClaudePricingTable.resolve("claude-sonnet-5"));
    }

    @Test
    public void claudeFableReleasesHaveTheirOwnRates() {
        // https://platform.claude.com/docs/en/about-claude/pricing
        ClaudePricing fable52 = new ClaudePricing(8.0, 40.0, 10.0, 0.20);
        ClaudePricing fable51 = new ClaudePricing(10.0, 50.0, 12.5, 0.25);
        for (String suffix : new String[]{"", "-2026-11-01", "[1m]"}) {
            assertEquals(fable52, ClaudePricingTable.resolve("claude-fable-5-2" + suffix));
            assertEquals(fable52, ClaudePricingTable.resolve("claude-fable-5.2" + suffix));
            assertEquals(fable51, ClaudePricingTable.resolve("claude-fable-5-1" + suffix));
        }
        assertEquals(new ClaudePricing(10.0, 50.0, 12.5, 1.0), ClaudePricingTable.resolve("claude-fable-5"));
    }

    @Test
    public void claudeAppliesAbove200KTierForSonnet4() {
        ClaudePricing pricing = ClaudePricingTable.resolve("claude-sonnet-4");
        assertNotNull(pricing);
        // Under the 200K request threshold uses the base input rate (3.0); above it uses 6.0.
        double under = pricing.costUsd(1_000, 0, 0, 0);
        double over = pricing.costUsd(300_000, 0, 0, 0);
        assertEquals(1_000 / 1_000_000.0 * 3.0, under, 1e-9);
        assertEquals(300_000 / 1_000_000.0 * 6.0, over, 1e-9);
    }

    @Test
    public void codexResolveReturnsNullForUnknownButDefaultOtherwise() {
        assertNull(CodexPricingTable.resolve("custom-codex-without-pricing"));
        assertNull(CodexPricingTable.resolve(null));
        assertEquals(1.25, CodexPricingTable.resolveOrDefault("totally-unknown").inputCostPer1M(), 1e-9);
    }

    @Test
    public void codexAliasesBareGpt56ToSol() {
        // Bare "gpt-5.6" and a dated snapshot both resolve to gpt-5.6-sol pricing.
        assertEquals(5.0, CodexPricingTable.resolve("gpt-5.6").inputCostPer1M(), 1e-9);
        assertEquals(5.0, CodexPricingTable.resolve("gpt-5.6-sol-2026-01-15").inputCostPer1M(), 1e-9);
    }

    @Test
    public void codexResolvesGpt6SolAndLunaBeforeTheBareGpt6Prefix() {
        // "gpt-6" itself still aliases to gpt-6-astra, but the newer Sol / Luna ids must win
        // over that prefix match (prefix order in CodexPricingTable) and survive snapshots.
        // GPT-6 Sol is $2/$10 and GPT-6 Luna is $0.1/$0.5 per 1M tokens (cache read = 10% of input).
        assertEquals(2.0, CodexPricingTable.resolve("gpt-6-sol").inputCostPer1M(), 1e-9);
        assertEquals(10.0, CodexPricingTable.resolve("gpt-6-sol").outputCostPer1M(), 1e-9);
        assertEquals(0.2, CodexPricingTable.resolve("gpt-6-sol").cacheReadCostPer1M(), 1e-9);
        assertEquals(2.0, CodexPricingTable.resolve("gpt-6-sol-2026-02-01").inputCostPer1M(), 1e-9);
        assertEquals(0.1, CodexPricingTable.resolve("gpt-6-luna").inputCostPer1M(), 1e-9);
        assertEquals(0.5, CodexPricingTable.resolve("gpt-6-luna").outputCostPer1M(), 1e-9);
        assertEquals(0.01, CodexPricingTable.resolve("gpt-6-luna").cacheReadCostPer1M(), 1e-9);
        assertEquals(10.0, CodexPricingTable.resolve("gpt-6").inputCostPer1M(), 1e-9);
    }

    @Test
    public void codexResolvesGpt61SolBeforeTheBareGpt6Prefix() {
        // "gpt-6.1-sol" is the newer point release and keeps the GPT-6 Sol rate ($2/$10).
        // Because its id starts with "gpt-6" it must be matched before that bare prefix
        // (which aliases to the $10/$50 gpt-6-astra) and survive dated snapshots.
        assertEquals(2.0, CodexPricingTable.resolve("gpt-6.1-sol").inputCostPer1M(), 1e-9);
        assertEquals(10.0, CodexPricingTable.resolve("gpt-6.1-sol").outputCostPer1M(), 1e-9);
        assertEquals(0.1, CodexPricingTable.resolve("gpt-6.1-sol").cacheReadCostPer1M(), 1e-9);
        assertEquals(2.0, CodexPricingTable.resolve("gpt-6.1-sol-2026-04-01").inputCostPer1M(), 1e-9);
    }

    @Test
    public void codexPointReleasesOutrankBareModelPrefixes() {
        // https://developers.openai.com/api/docs/models
        assertCodex("gpt-6.3-astra", 8.0, 40.0, 0.4);
        assertCodex("gpt-6.2-astra", 8.0, 40.0, 0.4);
        assertCodex("gpt-6.2-sol", 2.0, 10.0, 0.1);
        assertCodex("gpt-6.1-terra", 1.0, 5.0, 0.05);
        assertCodex("gpt-5.6-terra", 2.0, 12.0, 0.2);
        assertCodex("gpt-5.6-luna", 0.2, 1.2, 0.02);
        assertCodex("gpt-5.5", 5.0, 30.0, 0.5);
        assertCodex("gpt-5.2", 1.75, 14.0, 0.175);
        // The bare ids keep their own rates.
        assertCodex("gpt-6", 10.0, 50.0, 1.0);
        assertCodex("gpt-5", 1.25, 10.0, 0.125);
    }

    private static void assertCodex(String model, double input, double output, double cacheRead) {
        CodexPricing expected = new CodexPricing(input, output, cacheRead);
        assertEquals(model, expected, CodexPricingTable.resolve(model));
        assertEquals(model, expected, CodexPricingTable.resolve(model + "-2026-04-23"));
    }
}
