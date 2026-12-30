package com.github.claudecodegui.provider.pricing;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonParser;

import java.io.IOException;
import java.io.InputStreamReader;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Pattern;

/** Offline API list prices shared by the usage scanner and reply footer. */
public final class BuiltinPrices {
    public static final long HAIKU_THRESHOLD = 100_000;
    static final long GPT_THRESHOLD = 272_000;
    private static final Pattern SUFFIX = Pattern.compile(
            "(?:-v\\d+:\\d+|\\[1m]|-(?:minimal|low|medium|high|xhigh|max|ultra)|[-@]\\d{8}|-\\d{4}-\\d{2}-\\d{2})$");
    private static final Pattern CLAUDE_VERSION = Pattern.compile("^(claude-[a-z]+-\\d+)\\.(\\d+)");
    private static final Map<String, Rates> PRICES = load();

    // https://developers.openai.com/api/docs/pricing.md lists long rates per request, including cache.
    private static final Set<String> LONG_CONTEXT = Set.of(
            "gpt-5.4", "gpt-5.4-pro", "gpt-5.5", "gpt-5.5-pro", "gpt-5.6-luna", "gpt-5.6-terra", "gpt-5.6-sol",
            "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.2-astra",
            "gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.3-astra-healthcare", "gpt-6.1-terra-healthcare", "gpt-6-luna-healthcare");
    private static final Set<String> FAST = Set.of(
            "gpt-5.1", "gpt-5.2", "gpt-5.4", "gpt-5.4-mini", "gpt-5.5", "gpt-5.6-luna", "gpt-5.6-terra",
            "gpt-5.6-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-6.1-sol", "gpt-6.1-terra",
            "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra");

    private BuiltinPrices() {}

    /** USD per million disjoint tokens. Missing cache rates do not imply free cache use. */
    public record Rates(double input, double output, Double read, Double write) {
        public Double cost(long inputs, long outputs, long reads, long writes, long hourWrites) {
            if ((read == null && reads > 0) || (write == null && writes > 0)) {
                return null;
            }
            // Claude reports one-hour writes as a subset of total cache creation.
            long hours = Math.min(writes, Math.max(0, hourWrites));
            return (inputs * input + outputs * output + reads * (read == null ? 0 : read)
                    + (writes - hours) * (write == null ? 0 : write) + hours * (2 * input)) / 1_000_000;
        }

        private Rates scaled(double in, double out) {
            return new Rates(input * in, output * out, read == null ? null : read * in,
                    write == null ? null : write * in);
        }
    }

    /** Remove only known wrappers. Keep product variants such as Pro and Fast distinct. */
    public static String normalize(String id) {
        if (id == null) {
            return "";
        }
        String key = id.substring(id.lastIndexOf('/') + 1).trim().toLowerCase(Locale.ROOT);
        int vendor = key.indexOf("anthropic.claude-");
        if (vendor >= 0) {
            key = key.substring(vendor + "anthropic.".length());
        }
        var suffix = SUFFIX.matcher(key);
        while (!PRICES.containsKey(key) && suffix.find()) {
            key = key.substring(0, suffix.start());
            suffix.reset(key);
        }
        return switch (key) {
            case "gpt-6" -> "gpt-6-astra";
            case "gpt-5.6" -> "gpt-5.6-sol";
            default -> CLAUDE_VERSION.matcher(key).replaceFirst("$1-$2");
        };
    }

    /** A turn total alone cannot establish whether any individual call crossed the long-context threshold. */
    static boolean ambiguousContext(String model, long turnInput) {
        return turnInput > GPT_THRESHOLD && LONG_CONTEXT.contains(normalize(model));
    }

    public static Rates get(String model) {
        return get(model, 0, false);
    }

    /** Select a tier using one request's input, including cache reads and writes. */
    public static Rates get(String model, long requestInput, boolean fast) {
        String key = normalize(model);
        Rates rates = PRICES.get(key);
        if (rates == null) {
            return null;
        }
        if (key.equals("claude-haiku-5-5") && requestInput > HAIKU_THRESHOLD) {
            return rates.scaled(5, 5);
        }
        if (fast && key.startsWith("claude-")) {
            return PRICES.getOrDefault(key + "-fast", rates);
        }
        if (fast && FAST.contains(key)) {
            double factor = key.equals("gpt-5.5") ? 2.5 : 2;
            rates = rates.scaled(factor, factor);
            if (key.equals("gpt-5.5") || key.equals("gpt-5.4")) {
                return rates;
            }
        }
        return requestInput > GPT_THRESHOLD && LONG_CONTEXT.contains(key) ? rates.scaled(2, 1.5) : rates;
    }

    // TokenTracker curated overrides and LiteLLM seed prices (see usage/TokenTracker-LICENSE.txt).
    private static Map<String, Rates> load() {
        try (var in = BuiltinPrices.class.getResourceAsStream("/usage/prices.json")) {
            var reader = new InputStreamReader(Objects.requireNonNull(in), StandardCharsets.UTF_8);
            Map<String, Rates> prices = new HashMap<>();
            for (var entry : JsonParser.parseReader(reader).getAsJsonObject().entrySet()) {
                JsonArray p = entry.getValue().getAsJsonArray();
                prices.put(entry.getKey(), new Rates(p.get(0).getAsDouble(), p.get(1).getAsDouble(),
                        optionalRate(p.get(2)), optionalRate(p.get(3))));
            }
            return Map.copyOf(prices);
        } catch (IOException error) {
            throw new UncheckedIOException(error);
        }
    }

    private static Double optionalRate(JsonElement value) {
        return value.isJsonNull() ? null : value.getAsDouble();
    }
}
