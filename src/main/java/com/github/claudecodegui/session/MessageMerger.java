package com.github.claudecodegui.session;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;

import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;

/**
 * Message merger.
 * Merges streaming assistant messages, ensuring previously displayed tool steps are not overwritten.
 */
public class MessageMerger {

    /**
     * Merge a streaming update into the accumulated assistant message. The top-level
     * {@code partial} flag describes just this update and must not survive in the result.
     * Unmarked snapshots can supply the full block order if they cover the previous content.
     */
    public JsonObject mergeAssistantMessage(JsonObject existingRaw, JsonObject newRaw) {
        if (newRaw == null) {
            return existingRaw != null ? existingRaw.deepCopy() : null;
        }

        if (existingRaw == null) {
            JsonObject initial = newRaw.deepCopy();
            initial.remove("partial");
            return initial;
        }

        JsonObject merged = existingRaw.deepCopy();

        // Only the incoming envelope determines the scope of this update.
        boolean partial = new JsonPrimitive(true).equals(newRaw.get("partial"));
        for (Map.Entry<String, JsonElement> entry : newRaw.entrySet()) {
            if ("message".equals(entry.getKey()) || "partial".equals(entry.getKey())) {
                continue;
            }
            merged.add(entry.getKey(), entry.getValue().deepCopy());
        }

        JsonObject incomingMessage = newRaw.has("message") && newRaw.get("message").isJsonObject()
            ? newRaw.getAsJsonObject("message")
            : null;

        if (incomingMessage == null) {
            return merged;
        }

        JsonObject mergedMessage = merged.has("message") && merged.get("message").isJsonObject()
            ? merged.getAsJsonObject("message")
            : new JsonObject();

        // Copy new metadata (keep latest stop_reason, usage, etc.)
        for (Map.Entry<String, JsonElement> entry : incomingMessage.entrySet()) {
            if ("content".equals(entry.getKey())) {
                continue;
            }
            mergedMessage.add(entry.getKey(), entry.getValue().deepCopy());
        }

        mergeAssistantContentArray(mergedMessage, incomingMessage, partial);
        merged.add("message", mergedMessage);
        return merged;
    }

    /**
     * Match tools by ID and text within the boundaries they establish. A partial update
     * can repeat an ID to refresh its payload but cannot move older text across a new tool.
     */
    private void mergeAssistantContentArray(JsonObject targetMessage, JsonObject incomingMessage, boolean partial) {
        JsonArray baseContent = targetMessage.has("content") && targetMessage.get("content").isJsonArray()
            ? targetMessage.getAsJsonArray("content")
            : new JsonArray();

        Map<String, Integer> indexByKey = buildContentIndex(baseContent);
        Set<Integer> consumedUnkeyedIndexes = new HashSet<>();

        JsonArray incomingContent = incomingMessage.has("content") && incomingMessage.get("content").isJsonArray()
            ? incomingMessage.getAsJsonArray("content")
            : null;

        if (incomingContent == null) {
            targetMessage.add("content", baseContent);
            return;
        }

        // Distinguish three snapshot shapes when baseContent already contains keyed blocks:
        // 1. Cumulative snapshots that replay existing keys bracket each segment explicitly.
        // 2. Partial snapshots carrying only brand-new keys belong strictly after lastKeyedIdx.
        // 3. Unkeyed-only snapshots may either replay every segment of the turn (e.g. Grok's
        //    turn-end text/thinking summary) or deliver only the active post-tool segment.
        int lastKeyedIdx = lastKeyedBlockIndex(baseContent);
        boolean replaysExistingKey = false;
        boolean hasIncomingKey = false;
        for (int i = 0; i < incomingContent.size(); i++) {
            JsonElement el = incomingContent.get(i);
            if (el.isJsonObject()) {
                String k = getContentBlockKey(el.getAsJsonObject());
                if (k != null) {
                    hasIncomingKey = true;
                    if (indexByKey.containsKey(k)) {
                        replaysExistingKey = true;
                        break;
                    }
                }
            }
        }
        if (!partial && ((replaysExistingKey && isCompleteReplay(baseContent, incomingContent))
                || (lastKeyedIdx < 0 && hasIncomingKey && isFirstToolReplay(baseContent, incomingContent)))) {
            targetMessage.add("content", incomingContent.deepCopy());
            return;
        }
        if (!partial && !hasIncomingKey && lastKeyedIdx >= 0 && lastKeyedIdx < baseContent.size() - 1
                && mergeFullSummary(baseContent, incomingContent)) {
            targetMessage.add("content", baseContent);
            return;
        }
        int unkeyedStartIndex = (!replaysExistingKey && hasIncomingKey) ? lastKeyedIdx + 1 : 0;
        int sealedBoundaryIndex = replaysExistingKey ? 0 : lastKeyedIdx + 1;

        for (int i = 0; i < incomingContent.size(); i++) {
            JsonElement element = incomingContent.get(i);
            JsonElement elementCopy = element.deepCopy();

            if (element.isJsonObject()) {
                JsonObject block = element.getAsJsonObject();
                String key = getContentBlockKey(block);
                if (key != null && indexByKey.containsKey(key)) {
                    int idx = indexByKey.get(key);
                    baseContent.set(idx, elementCopy);
                    unkeyedStartIndex = Math.max(unkeyedStartIndex, idx + 1);
                    continue;
                }
                int unkeyedEndExclusive = nextExistingKeyIndexInBase(
                        incomingContent, i + 1, indexByKey, baseContent.size());
                if (key == null) {
                    int effectiveStartIndex = unkeyedStartIndex;
                    if (!replaysExistingKey && !hasIncomingKey && lastKeyedIdx >= 0
                            && effectiveStartIndex <= lastKeyedIdx) {
                        int tailMatches = countUnconsumedMatchesInRange(
                                baseContent, block, consumedUnkeyedIndexes,
                                lastKeyedIdx + 1, unkeyedEndExclusive, 0);
                        int remainingSameType = countIncomingBlocksOfSameType(incomingContent, i, block);
                        if (tailMatches > 0 && remainingSameType <= tailMatches) {
                            effectiveStartIndex = lastKeyedIdx + 1;
                        }
                    }
                    int idx = findMatchingUnkeyedBlockIndex(
                            baseContent, block, consumedUnkeyedIndexes,
                            effectiveStartIndex, unkeyedEndExclusive, sealedBoundaryIndex);
                    if (idx >= 0) {
                        baseContent.set(idx, mergeUnkeyedBlock(baseContent.get(idx).getAsJsonObject(), block));
                        consumedUnkeyedIndexes.add(idx);
                        if (replaysExistingKey) {
                            unkeyedStartIndex = idx + 1;
                        }
                        continue;
                    }

                    // Fallback: merge with last same-type block instead of adding duplicate
                    int lastSameTypeIdx = findLastSameTypeBlockIndex(baseContent, block);
                    if (lastSameTypeIdx >= effectiveStartIndex && lastSameTypeIdx < unkeyedEndExclusive) {
                        baseContent.set(lastSameTypeIdx,
                                mergeUnkeyedBlock(baseContent.get(lastSameTypeIdx).getAsJsonObject(), block));
                        continue;
                    }
                }

                // A partial update can fill a gap before the next known tool. Only a replay
                // may use a later text match to move the new tool ahead of existing prose.
                int insertAt = replaysExistingKey && !partial
                        ? findInsertionIndex(baseContent, incomingContent, i + 1,
                                unkeyedStartIndex, unkeyedEndExclusive, indexByKey, consumedUnkeyedIndexes)
                        : Math.max(unkeyedStartIndex, unkeyedEndExclusive);
                if (insertAt < baseContent.size()) {
                    indexByKey.replaceAll((id, index) -> index >= insertAt ? index + 1 : index);
                }
                baseContent.asList().add(insertAt, elementCopy);
                if (key != null) {
                    indexByKey.put(key, insertAt);
                }
                if (key != null || replaysExistingKey) {
                    unkeyedStartIndex = insertAt + 1;
                }
                continue;
            }

            baseContent.add(elementCopy);
        }

        targetMessage.add("content", baseContent);
    }

    /**
     * Build an index of content blocks by their unique keys.
     */
    private Map<String, Integer> buildContentIndex(JsonArray contentArray) {
        Map<String, Integer> index = new HashMap<>();
        for (int i = 0; i < contentArray.size(); i++) {
            JsonElement element = contentArray.get(i);
            if (!element.isJsonObject()) {
                continue;
            }
            JsonObject block = element.getAsJsonObject();
            String key = getContentBlockKey(block);
            if (key != null && !index.containsKey(key)) {
                index.put(key, i);
            }
        }
        return index;
    }

    /**
     * Get the unique key for a content block.
     */
    private String getContentBlockKey(JsonObject block) {
        if (block.has("id") && block.get("id").isJsonPrimitive()) {
            return block.get("id").getAsString();
        }

        if (block.has("tool_use_id") && block.get("tool_use_id").isJsonPrimitive()) {
            return "tool_result:" + block.get("tool_use_id").getAsString();
        }

        return null;
    }

    private int lastKeyedBlockIndex(JsonArray contentArray) {
        for (int i = contentArray.size() - 1; i >= 0; i--) {
            JsonElement el = contentArray.get(i);
            if (el.isJsonObject() && getContentBlockKey(el.getAsJsonObject()) != null) {
                return i;
            }
        }
        return -1;
    }

    private int nextExistingKeyIndexInBase(
            JsonArray incomingContent,
            int startIncomingIdx,
            Map<String, Integer> indexByKey,
            int defaultEnd
    ) {
        for (int i = startIncomingIdx; i < incomingContent.size(); i++) {
            JsonElement el = incomingContent.get(i);
            if (el.isJsonObject()) {
                String k = getContentBlockKey(el.getAsJsonObject());
                if (k != null && indexByKey.containsKey(k)) {
                    return indexByKey.get(k);
                }
            }
        }
        return defaultEnd;
    }

    /**
     * Before the first tool arrives, deltas can represent just the trailing text or both
     * sides joined together. Require prose on both sides and an exact match. A tool
     * followed by a similar new answer alone cannot relocate an earlier draft.
     */
    private boolean isFirstToolReplay(JsonArray base, JsonArray incoming) {
        if (base.isEmpty() || !base.get(base.size() - 1).isJsonObject()) {
            return false;
        }
        JsonObject tail = base.get(base.size() - 1).getAsJsonObject();
        if (!"text".equals(getContentBlockType(tail)) || tail.size() != 2 || getTextContent(tail).isEmpty()) {
            return false;
        }
        int prefix = base.size() - 1;
        if (incoming.size() < prefix + 3 || !base.asList().subList(0, prefix).equals(incoming.asList().subList(0, prefix))) {
            return false;
        }
        Set<String> tools = new HashSet<>();
        StringBuilder joined = new StringBuilder();
        boolean matchedTail = false;
        boolean hasClosingText = false;
        for (int i = prefix; i < incoming.size(); i++) {
            if (!incoming.get(i).isJsonObject()) {
                return false;
            }
            JsonObject block = incoming.get(i).getAsJsonObject();
            String key = getContentBlockKey(block);
            if (key == null && "text".equals(getContentBlockType(block))) {
                String text = getTextContent(block);
                joined.append(text);
                if (!tools.isEmpty() && !text.isEmpty()) {
                    hasClosingText = true;
                    matchedTail |= tail.equals(block);
                }
            } else if (key == null || !"tool_use".equals(getContentBlockType(block))
                    || joined.isEmpty() || !tools.add(key)) {
                return false;
            }
        }
        return matchedTail || (hasClosingText && getTextContent(tail).contentEquals(joined));
    }

    /**
     * Accept an unmarked replay when all previous blocks occur in order and tool IDs are unique.
     * Only the previous trailing text may grow. It can be followed by more tools in the replay,
     * so keep scanning after the match to reject duplicate IDs.
     */
    private boolean isCompleteReplay(JsonArray base, JsonArray incoming) {
        if (incoming.size() < base.size()) {
            return false;
        }
        Set<String> seenKeys = new HashSet<>();
        int next = 0;
        for (JsonElement element : incoming) {
            if (!element.isJsonObject()) {
                return false;
            }
            JsonObject block = element.getAsJsonObject();
            String key = getContentBlockKey(block);
            if (key != null && !seenKeys.add(key)) {
                return false;
            }
            if (next == base.size() || !base.get(next).isJsonObject()) {
                continue;
            }
            JsonObject previous = base.get(next).getAsJsonObject();
            if (key != null ? key.equals(getContentBlockKey(previous))
                    : matchesReplayBlock(previous, block, next == base.size() - 1)) {
                next++;
            }
        }
        return next == base.size();
    }

    /** Keep closed segments exact, allowing only a redundant thinking mirror or growth of the active text. */
    private boolean matchesReplayBlock(JsonObject previous, JsonObject incoming, boolean tail) {
        if (previous.equals(incoming)) {
            return true;
        }
        if (getContentBlockKey(previous) != null) {
            return false;
        }
        if ("thinking".equals(getContentBlockType(previous)) && previous.has("text") != incoming.has("text")) {
            // Streamed thoughts mirror thinking in text. Compare every other field, including signatures.
            JsonObject mirrored = (previous.has("text") ? previous : incoming).deepCopy();
            JsonObject plain = previous.has("text") ? incoming : previous;
            JsonElement mirror = mirrored.remove("text");
            return mirror.equals(mirrored.get("thinking")) && mirrored.equals(plain);
        }
        if (!tail || !"text".equals(getContentBlockType(previous)) || !"text".equals(getContentBlockType(incoming))) {
            return false;
        }
        // In [t, "A", u, "A more!", v], only "A more!" extends the old tail "A more".
        String prefix = getTextContent(previous);
        String updated = getTextContent(incoming);
        return !prefix.isEmpty() && updated.length() > prefix.length() && updated.startsWith(prefix);
    }

    // A full unkeyed summary can extend sealed text only if every segment, including the tail, aligns.
    private boolean mergeFullSummary(JsonArray base, JsonArray incoming) {
        int next = 0;
        for (JsonElement element : base) {
            if (!element.isJsonObject()) {
                return false;
            }
            JsonObject block = element.getAsJsonObject();
            if (getContentBlockKey(block) != null) {
                continue;
            }
            if (next >= incoming.size() || !incoming.get(next).isJsonObject()
                    || !blocksLikelyRepresentSameSegment(block, incoming.get(next).getAsJsonObject())) {
                return false;
            }
            next++;
        }
        if (next != incoming.size()) {
            return false;
        }
        next = 0;
        for (int i = 0; i < base.size(); i++) {
            JsonObject block = base.get(i).getAsJsonObject();
            if (getContentBlockKey(block) == null) {
                base.set(i, mergeUnkeyedBlock(block, incoming.get(next++).getAsJsonObject()));
            }
        }
        return true;
    }

    private int findInsertionIndex(JsonArray base, JsonArray incoming, int next,
                                   int start, int end, Map<String, Integer> indexByKey, Set<Integer> consumed) {
        for (int i = next; i < incoming.size() && start < end; i++) {
            if (!incoming.get(i).isJsonObject()) {
                continue;
            }
            JsonObject block = incoming.get(i).getAsJsonObject();
            String key = getContentBlockKey(block);
            if (key != null) {
                if (indexByKey.containsKey(key)) {
                    break;
                }
                continue;
            }
            int match = findMatchingUnkeyedBlockIndex(base, block, consumed, start, end, 0);
            if (match >= 0) {
                return match;
            }
        }
        return Math.max(start, end);
    }

    private int countIncomingBlocksOfSameType(
            JsonArray incomingContent,
            int startIncomingIdx,
            JsonObject referenceBlock
    ) {
        String targetType = getContentBlockType(referenceBlock);
        if (targetType == null) {
            return 0;
        }
        int count = 0;
        for (int i = startIncomingIdx; i < incomingContent.size(); i++) {
            JsonElement el = incomingContent.get(i);
            if (el.isJsonObject() && getContentBlockKey(el.getAsJsonObject()) == null
                    && targetType.equals(getContentBlockType(el.getAsJsonObject()))) {
                count++;
            }
        }
        return count;
    }

    private int countUnconsumedMatchesInRange(
            JsonArray baseContent,
            JsonObject incomingBlock,
            Set<Integer> consumedUnkeyedIndexes,
            int startIndex,
            int endExclusive,
            int sealedBoundaryIndex
    ) {
        String incomingType = getContentBlockType(incomingBlock);
        if (incomingType == null) {
            return 0;
        }
        int count = 0;
        int upper = Math.min(endExclusive, baseContent.size());
        for (int i = Math.max(0, startIndex); i < upper; i++) {
            if (consumedUnkeyedIndexes.contains(i)) {
                continue;
            }
            JsonElement existingElement = baseContent.get(i);
            if (!existingElement.isJsonObject()) {
                continue;
            }
            JsonObject existingBlock = existingElement.getAsJsonObject();
            if (getContentBlockKey(existingBlock) != null
                    || !incomingType.equals(getContentBlockType(existingBlock))) {
                continue;
            }
            boolean match = i < sealedBoundaryIndex
                    ? canReplaySealedPreKeyBlock(existingBlock, incomingBlock)
                    : blocksLikelyRepresentSameSegment(existingBlock, incomingBlock);
            if (match) {
                count++;
            }
        }
        return count;
    }

    private int findMatchingUnkeyedBlockIndex(
            JsonArray baseContent,
            JsonObject incomingBlock,
            Set<Integer> consumedUnkeyedIndexes,
            int startIndex,
            int endExclusive,
            int sealedBoundaryIndex
    ) {
        String incomingType = getContentBlockType(incomingBlock);
        if (incomingType == null) {
            return -1;
        }

        int upper = Math.min(endExclusive, baseContent.size());
        for (int i = Math.max(0, startIndex); i < upper; i++) {
            if (consumedUnkeyedIndexes.contains(i)) {
                continue;
            }

            JsonElement existingElement = baseContent.get(i);
            if (!existingElement.isJsonObject()) {
                continue;
            }

            JsonObject existingBlock = existingElement.getAsJsonObject();
            if (getContentBlockKey(existingBlock) != null) {
                continue;
            }

            if (!incomingType.equals(getContentBlockType(existingBlock))) {
                continue;
            }

            boolean match = i < sealedBoundaryIndex
                    ? canReplaySealedPreKeyBlock(existingBlock, incomingBlock)
                    : blocksLikelyRepresentSameSegment(existingBlock, incomingBlock);
            if (match) {
                return i;
            }
        }

        return -1;
    }

    /**
     * Once a tool block is recorded in {@code baseContent}, pre-tool unkeyed segments are
     * sealed. When an incoming snapshot does not replay that tool's key, a pre-tool block
     * may still deduplicate an already-streamed segment (or fill an empty placeholder),
     * never absorb longer post-tool prose that merely shares a leading phrase.
     */
    private boolean canReplaySealedPreKeyBlock(JsonObject existingBlock, JsonObject incomingBlock) {
        String type = getContentBlockType(incomingBlock);
        if ("text".equals(type)) {
            String existing = getTextContent(existingBlock);
            String incoming = getTextContent(incomingBlock);
            return existing.isEmpty() || existing.startsWith(incoming);
        }
        if ("thinking".equals(type)) {
            String existing = getThinkingContent(existingBlock);
            String incoming = getThinkingContent(incomingBlock);
            return existing.isEmpty() || incoming.isEmpty() || existing.startsWith(incoming);
        }
        return existingBlock.equals(incomingBlock);
    }

    private JsonObject mergeUnkeyedBlock(JsonObject existingBlock, JsonObject incomingBlock) {
        String type = getContentBlockType(incomingBlock);
        JsonObject merged = incomingBlock.deepCopy();

        if ("text".equals(type)) {
            merged.addProperty("text", preferMoreCompleteContent(
                    getTextContent(existingBlock),
                    getTextContent(incomingBlock)
            ));
            return merged;
        }

        if ("thinking".equals(type)) {
            String thinking = preferMoreCompleteContent(
                    getThinkingContent(existingBlock),
                    getThinkingContent(incomingBlock)
            );
            if (thinking != null && !thinking.isEmpty()) {
                merged.addProperty("thinking", thinking);
                merged.addProperty("text", thinking);
            }
        }

        return merged;
    }

    private boolean blocksLikelyRepresentSameSegment(JsonObject existingBlock, JsonObject incomingBlock) {
        String type = getContentBlockType(incomingBlock);
        if (type == null || !type.equals(getContentBlockType(existingBlock))) {
            return false;
        }

        if ("text".equals(type)) {
            // Text blocks matched across a segment boundary must be strictly
            // prefix-related: two segments separated by a tool_use should share no
            // prefix relation, whereas the lenient suffix-prefix overlap would fire
            // on incidental shared boundaries (code fences, Markdown markers) and
            // wrongly merge a new segment into the previous one.
            return contentLooksRelatedStrict(getTextContent(existingBlock), getTextContent(incomingBlock));
        }

        if ("thinking".equals(type)) {
            String existingThinking = getThinkingContent(existingBlock);
            String incomingThinking = getThinkingContent(incomingBlock);
            // During early streaming, thinking content may not yet be populated,
            // so type-based matching alone determines block identity.
            if (existingThinking.isEmpty() || incomingThinking.isEmpty()) {
                return true;
            }
            // Thinking blocks can cross the same segment boundaries as text blocks.
            // A suffix-prefix overlap is especially easy to trigger with Markdown
            // markers (for example, adjacent "**...**" summaries), so only a
            // prefix-related snapshot may update the existing block.
            return contentLooksRelatedStrict(existingThinking, incomingThinking);
        }

        return existingBlock.equals(incomingBlock);
    }

    private int findLastSameTypeBlockIndex(JsonArray baseContent, JsonObject incomingBlock) {
        String incomingType = getContentBlockType(incomingBlock);
        if (incomingType == null) {
            return -1;
        }
        // Only consider the tail of baseContent — do not cross keyed blocks
        // (tool_use, tool_result) to avoid merging content from different segments.
        // E.g., [text_1, tool_use, text_2] should NOT merge text_2 into text_1.
        for (int i = baseContent.size() - 1; i >= 0; i--) {
            JsonElement element = baseContent.get(i);
            if (!element.isJsonObject()) {
                continue;
            }
            JsonObject existingBlock = element.getAsJsonObject();
            // Stop scanning if we hit a keyed block (tool_use, tool_result)
            if (getContentBlockKey(existingBlock) != null) {
                break;
            }
            // Honour the same segment boundary as the primary matcher: a same-type
            // tail block that is NOT prefix-related to the incoming block belongs to
            // a different segment, so do not merge into it - fall through to adding
            // the incoming block as a new one instead.
            if (incomingType.equals(getContentBlockType(existingBlock))
                    && blocksLikelyRepresentSameSegment(existingBlock, incomingBlock)) {
                return i;
            }
        }
        return -1;
    }

    private String getContentBlockType(JsonObject block) {
        return block.has("type") && !block.get("type").isJsonNull()
                ? block.get("type").getAsString()
                : null;
    }

    private String getTextContent(JsonObject block) {
        return block.has("text") && !block.get("text").isJsonNull()
                ? block.get("text").getAsString()
                : "";
    }

    private String getThinkingContent(JsonObject block) {
        if (block.has("thinking") && !block.get("thinking").isJsonNull()) {
            return block.get("thinking").getAsString();
        }
        return getTextContent(block);
    }

    // Whether two non-empty block contents are equal or one is a prefix of the other:
    // both relations describe one segment that is being filled by a fuller snapshot.
    private boolean isPrefixRelated(String existing, String incoming) {
        return existing.equals(incoming)
                || existing.startsWith(incoming)
                || incoming.startsWith(existing);
    }

    // Strict prefix-only relatedness for unkeyed text/thinking blocks. Omitting
    // suffix-prefix overlap prevents incidental shared boundaries (for example,
    // Markdown markers) from joining two independent streaming segments.
    private boolean contentLooksRelatedStrict(String existingText, String incomingText) {
        String existing = existingText != null ? existingText : "";
        String incoming = incomingText != null ? incomingText : "";
        // isPrefixRelated already treats an empty string as a prefix of any string,
        // so an empty block and a non-empty one are the same segment (the empty
        // one is the segment's leading edge before content arrives). This lets a
        // later, fuller snapshot fill an empty placeholder instead of duplicating
        // it.
        return isPrefixRelated(existing, incoming);
    }

    private String preferMoreCompleteContent(String existingText, String incomingText) {
        String existing = existingText != null ? existingText : "";
        String incoming = incomingText != null ? incomingText : "";

        if (incoming.isEmpty()) {
            return existing;
        }
        if (existing.isEmpty()) {
            return incoming;
        }
        if (incoming.startsWith(existing)) {
            return incoming;
        }
        if (existing.startsWith(incoming)) {
            return existing;
        }
        return incoming.length() >= existing.length() ? incoming : existing;
    }
}
