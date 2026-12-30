package com.github.claudecodegui.usage;

import com.google.gson.stream.JsonReader;
import com.google.gson.stream.JsonToken;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.*;
import java.util.regex.Pattern;

/**
 * Provider mappings and cumulative baselines adapted from TokenTracker's rollout.js
 * and codex-token-usage.js (MIT, see usage/TokenTracker-LICENSE.txt).
 * Values are disjoint: cache is excluded from input and reasoning from output.
 */
final class UsageParser {
    enum Source { Codex, Claude, Antigravity, DSH, Gemini, OpenCode }

    record Tokens(long input, long output, long read, long write, long reasoning) {
        static final Tokens ZERO = new Tokens(0, 0, 0, 0, 0);
        long total() { return input + output + read + write + reasoning; }
        Tokens minus(Tokens t) {
            return new Tokens(Math.max(0, input-t.input), Math.max(0, output-t.output),
                    Math.max(0, read-t.read), Math.max(0, write-t.write), Math.max(0, reasoning-t.reasoning));
        }
    }
    // Billing metadata stays separate from Tokens, which also participates in the deduplication key.
    record Entry(String key, long time, String model, String project, Tokens tokens, boolean chat, boolean reasoningKnown,
                 Boolean fast, long hourWrites) {
        Entry(String key, long time, String model, String project, Tokens tokens, boolean chat, boolean reasoningKnown) {
            this(key, time, model, project, tokens, chat, reasoningKnown, null, 0);
        }
    }

    // Only these fields survive the JSON reader. In particular skipValue consumes
    // code, prompts, images and tool results without building strings for them.
    private static final Set<String> OBJECTS = Set.of("payload", "message", "info", "usage", "tokens",
            "last_token_usage", "total_token_usage", "output_tokens_details", "data", "source", "config",
            "header", "cache", "time", "path", "collaboration_mode", "settings", "base_instructions", "provenance",
            "cache_creation");
    private static final Set<String> FIELDS = Set.of("type", "model", "modelID", "model_name", "id", "uuid",
            "turn_id", "timestamp", "time", "created", "created_at", "cwd", "role", "isMeta", "isSeeded",
            "seedLength", "seq", "inherited", "step_index", "input_tokens", "output_tokens", "cached_input_tokens",
            "cache_read_input_tokens", "cache_creation_input_tokens", "cache_write_input_tokens",
            "ephemeral_1h_input_tokens", "service_tier", "serviceTier", "speed",
            "reasoning_output_tokens", "thinking_tokens", "reasoning_tokens", "inputTokens", "outputTokens",
            "reasoningTokens", "cacheReadTokens", "cacheWriteTokens", "input", "cached", "output", "tool",
            "thoughts", "read", "write", "reasoning", "total", "requestId", "sessionId");
    private static final Pattern MODEL = Pattern.compile("(?i)(gpt|o[134]|claude|gemini|deepseek|qwen|glm|grok|kimi|minimax|mistral|llama|sonnet|opus|haiku)[a-z0-9._-]{0,72}");
    private static final Pattern LABEL = Pattern.compile("[\\p{L}\\p{N}._ -]{1,64}");
    private static final Pattern SECRET = Pattern.compile("(?i)(sk-|key|token|secret|password|ghp_|github_pat_|eyJ|[a-z0-9]{28})");

    static String hash(String raw) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(raw.getBytes(StandardCharsets.UTF_8));
            return HexFormat.of().formatHex(digest, 0, 16);
        } catch (NoSuchAlgorithmException e) { throw new AssertionError(e); }
    }

    // One name per priced model: drop Bedrock region/vendor and version, Vertex @date, tags such as [1m] and effort levels.
    private static final Pattern VENDOR = Pattern.compile("^(?:[a-z-]+\\.)?anthropic\\.|-v\\d+:\\d+$|\\[\\w+]$|-(?:minimal|low|medium|high|xhigh)$");

    static String model(String value) {
        String name = value.substring(value.lastIndexOf('/') + 1).toLowerCase(Locale.ROOT).replaceFirst("@(\\d{8})$", "-$1");
        name = VENDOR.matcher(name).replaceAll("");
        return MODEL.matcher(name).matches() && !SECRET.matcher(name).find() ? name : "";
    }

    static String project(String value) {
        if (value.isBlank()) {
            return "";
        }
        String path = value.replace('\\','/').replaceAll("/+$", "");
        String name = path.substring(path.lastIndexOf('/')+1);
        if (!LABEL.matcher(name).matches() || SECRET.matcher(name).find() || path.matches("(?i)(.:)?/(users|home)/[^/]+")) {
            return "#" + hash(path).substring(0, 8);
        }
        return name;
    }

    static Map<String,String> fields(JsonReader reader) throws IOException {
        Map<String,String> result = new HashMap<>();
        read(reader, "", result, 0);
        return result;
    }

    private static void read(JsonReader r, String prefix, Map<String,String> out, int depth) throws IOException {
        r.beginObject();
        while (r.hasNext()) {
            String key = r.nextName();
            JsonToken token = r.peek();
            if (token == JsonToken.BEGIN_OBJECT && depth < 5 && OBJECTS.contains(key)) {
                read(r, prefix + key + ".", out, depth+1);
            } else if (prefix.equals("message.") && key.equals("content")) {
                if (token == JsonToken.BEGIN_ARRAY) {
                    r.beginArray();
                    while (r.hasNext()) {
                        if (r.peek() != JsonToken.BEGIN_OBJECT) {
                            r.skipValue();
                            continue;
                        }
                        r.beginObject();
                        while (r.hasNext()) {
                            if (r.nextName().equals("type") && r.peek() == JsonToken.STRING) {
                                if ("text".equals(r.nextString())) {
                                    out.put("text", "1");
                                }
                            } else {
                                r.skipValue();
                            }
                        }
                        r.endObject();
                    }
                    r.endArray();
                } else {
                    if (token == JsonToken.STRING) {
                        out.put("text", "1");
                    }
                    r.skipValue();
                }
            } else if (token == JsonToken.NULL && (key.equals("service_tier") || key.equals("serviceTier"))) {
                r.nextNull();
                out.put(prefix + key, "default");
            } else if (FIELDS.contains(key) && (token == JsonToken.STRING || token == JsonToken.NUMBER || token == JsonToken.BOOLEAN)) {
                String value = token == JsonToken.BOOLEAN ? Boolean.toString(r.nextBoolean()) : r.nextString();
                if (value.length() <= 2048) {
                    out.put(prefix+key, value);
                }
            } else {
                r.skipValue();
            }
        }
        r.endObject();
    }

    // This state is checkpointed at a complete line boundary, never the raw row.
    String currentModel = "";
    boolean turnFast;
    String currentProject = "";
    String session = "";
    List<Tokens> heads = new ArrayList<>();
    long seedLength;
    boolean seeded;

    private static String first(Map<String,String> m, String... names) {
        for (String key : names) {
            if (m.containsKey(key)) {
                return m.get(key);
            }
        }
        return "";
    }

    private static boolean codexFast(Map<String,String> m, boolean fallback, String... prefixes) {
        for (String prefix : prefixes) {
            String tier = first(m, prefix + "service_tier", prefix + "serviceTier", prefix + "speed");
            if (!tier.isEmpty()) {
                return "fast".equalsIgnoreCase(tier) || "priority".equalsIgnoreCase(tier);
            }
        }
        return fallback;
    }

    private static long num(Map<String,String> m, String key) {
        try {
            String raw = m.get(key);
            if (raw==null) {
                return 0;
            }
            long n = Long.parseLong(raw);
            return n > 0 && n < 1_000_000_000_000L ? n : 0;
        } catch (NumberFormatException e) { return 0; }
    }
    private static long time(String raw) {
        if (raw.isEmpty()) {
            return 0;
        }
        try {
            return raw.indexOf('T') > 0 ? Instant.parse(raw).toEpochMilli() : Long.parseLong(raw);
        } catch (NumberFormatException | DateTimeParseException e) { return 0; }
    }

    private static Tokens usage(Map<String, String> m, String p, boolean codex) {
        long input = num(m, p + "input_tokens");
        long output = num(m, p + "output_tokens");
        long read = num(m, p + "cache_read_input_tokens");
        if (codex && !m.containsKey(p + "cache_read_input_tokens")) {
            read = num(m, p + "cached_input_tokens");
        }
        long write = Math.max(num(m, p + "cache_creation_input_tokens"), num(m, p + "cache_write_input_tokens"));
        long think = Math.min(output, codex ? num(m, p + "reasoning_output_tokens") :
                Math.max(num(m, p + "output_tokens_details.thinking_tokens"), num(m, p + "output_tokens_details.reasoning_tokens")));
        // Codex input includes both cache reads and cache writes.
        return new Tokens(codex ? Math.max(0, input-read-write) : input, output-think, read, write, think);
    }

    private Tokens delta(Tokens total, Tokens last) {
        if (total.total() == 0) {
            return last;
        }
        if (heads.remove(total)) {
            heads.add(total);
            return Tokens.ZERO;
        }
        Tokens prior = heads.isEmpty() ? Tokens.ZERO : heads.get(heads.size()-1);
        if (last.total() > 0) {
            heads.remove(total.minus(last));
        } else {
            heads.remove(prior);
        }
        heads.add(total);
        if (heads.size() > 32) {
            heads.remove(0);
        }
        if (last.total() > 0) {
            return last;
        }
        return total.total() < prior.total() ? total : total.minus(prior);
    }

    Entry parse(Source source, Map<String, String> m, boolean subagent) {
        String type = first(m,"type");
        String event = first(m,"payload.type");
        String cwd = first(m,"cwd","payload.cwd","data.cwd","path.cwd");
        if (!cwd.isEmpty()) {
            currentProject = project(cwd);
        }
        String name = first(m,"message.model","payload.model","payload.model_name","payload.collaboration_mode.settings.model",
                "data.message.source.model","data.model","data.header.config.model","model","modelID",
                "payload.base_instructions.provenance.model");
        if (source == Source.Claude && type.equals("assistant")) {
            currentModel = "";
        }
        if (!name.isEmpty() && (source != Source.Codex || type.equals("turn_context")
 || type.equals("session_meta") || event.equals("token_count"))) {
            currentModel = model(name);
        }
        long at = time(first(m,"timestamp","time","data.time","data.timestamp","time.created","created_at"));
        String id = first(m,"message.id","uuid","id","requestId");
        boolean chat = false;
        Boolean fast = null;
        long hourWrites = 0;
        Tokens t = Tokens.ZERO;
        switch (source) {
            case Codex -> {
                if ("session_meta".equals(type)) {
                    session = hash(first(m,"payload.id"));
                }
                if ("session_meta".equals(type) || "turn_context".equals(type)) {
                    turnFast = codexFast(m, false, "payload.", "payload.collaboration_mode.settings.", "");
                }
                if (!"event_msg".equals(type)) {
                    return null;
                }
                chat = "user_message".equals(event);
                if ("token_count".equals(event)) {
                    Tokens total = usage(m,"payload.info.total_token_usage.", true);
                    if (total.total() == 0 && m.containsKey("payload.info.total_token_usage.input_tokens")) {
                        heads.clear();
                        return null;
                    }
                    t = delta(total, usage(m,"payload.info.last_token_usage.", true));
                    fast = codexFast(m, turnFast, "payload.info.last_token_usage.", "payload.info.", "payload.", "",
                            "payload.info.total_token_usage.");
                    id = at + ":" + total + ":" + t;
                } else {
                    id = first(m,"payload.turn_id","turn_id","id");
                    if (id.isEmpty()) {
                        id = "turn:" + at;
                    }
                }
            }
            case Claude -> {
                chat = !subagent && type.equals("user") && m.containsKey("text") && !"true".equals(m.get("isMeta"));
                if (type.equals("assistant") || "assistant".equals(m.get("message.role"))) {
                    String p = m.containsKey("message.usage.input_tokens") || m.containsKey("message.usage.output_tokens") ?
                            "message.usage." : "usage.";
                    t = usage(m, p, false);
                    fast = switch (first(m, p + "speed", "message.speed", "speed")) {
                        case "fast" -> true;
                        case "standard" -> false;
                        default -> null;
                    };
                    hourWrites = Math.min(t.write(), num(m, p + "cache_creation.ephemeral_1h_input_tokens"));
                }
            }
            case DSH -> {
                if (type.equals("session") || type.equals("session/start")) {
                    session = hash(first(m,"id","data.id","data.sessionId"));
                    seedLength = Math.max(num(m,"seedLength"), num(m,"data.seedLength"));
                    seeded = seedLength == 0 && "true".equals(first(m,"isSeeded","data.isSeeded"));
                }
                if (type.equals("session/end-seed") && "true".equals(m.get("data.inherited"))) {
                    seeded = false;
                }
                if (seeded || num(m,"seq") < seedLength) {
                    return null;
                }
                chat = type.equals("user/message") || type.equals("message/user");
                id = first(m,"data.message.id","data.id","id");
                if (id.isEmpty() && m.containsKey("seq") && !session.isEmpty()) {
                    id = session + ":" + m.get("seq");
                }
                if (type.equals("assistant/message") || type.equals("message/assistant")) {
                    String p = m.keySet().stream().anyMatch(k -> k.startsWith("data.usage.")) ? "data.usage." : "usage.";
                    t = new Tokens(num(m, p + "inputTokens"), num(m, p + "outputTokens"), num(m, p + "cacheReadTokens"),
                            num(m, p + "cacheWriteTokens"), num(m, p + "reasoningTokens"));
                }
            }
            case Gemini -> {
                chat = type.equals("user");
                long input = num(m,"tokens.input");
                long read = num(m,"tokens.cached");
                long out = num(m,"tokens.output") + num(m,"tokens.tool");
                long think = num(m,"tokens.thoughts");
                if (num(m,"tokens.total") == input + out + think) {
                    input = Math.max(0, input-read);
                }
                t = delta(new Tokens(input, out, read, 0, think), Tokens.ZERO);
            }
            case OpenCode -> {
                chat = "user".equals(m.get("role"));
                if ("assistant".equals(m.get("role"))) {
                    t = new Tokens(num(m,"tokens.input"), num(m,"tokens.output"),
                        num(m,"tokens.cache.read"), num(m,"tokens.cache.write"), num(m,"tokens.reasoning"));
                }
            }
            case Antigravity -> {
                chat = type.equals("USER_INPUT");
                if (type.equals("PLANNER_RESPONSE")) {
                    t = usage(m,"usage.", false);
                }
            }
        }
        if (!chat && t.total() == 0) {
            return null;
        }
        if (id.isEmpty()) {
            id = session + ":" + at + ":" + t;
        }
        boolean known = chat || t.reasoning()>0 || switch (source) {
            case Codex -> m.containsKey("payload.info.last_token_usage.reasoning_output_tokens")
 || m.containsKey("payload.info.total_token_usage.reasoning_output_tokens");
            case Claude, Antigravity -> m.keySet().stream().anyMatch(k -> k.endsWith(".thinking_tokens")
 || k.endsWith(".reasoning_tokens"));
            case DSH -> m.containsKey("data.usage.reasoningTokens") || m.containsKey("usage.reasoningTokens");
            case Gemini -> m.containsKey("tokens.thoughts");
            case OpenCode -> m.containsKey("tokens.reasoning");
        };
        return new Entry(hash(source + ":" + chat + ":" + id), at, currentModel, currentProject, t, chat, known, fast, hourWrites);
    }
}
