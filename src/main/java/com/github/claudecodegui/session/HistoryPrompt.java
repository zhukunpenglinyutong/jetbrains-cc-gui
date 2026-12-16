package com.github.claudecodegui.session;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import java.util.ArrayList;
import java.util.List;

/** Display text and a verified seek position, without attachments or reply bodies. */
public record HistoryPrompt(int turn, String id, String text) {
    static List<HistoryPrompt> claudeDirectory(JsonObject page) {
        if (page == null || !page.has("directory") || !page.get("directory").isJsonArray()) {
            return List.of();
        }
        MessageParser parser = new MessageParser();
        List<HistoryPrompt> prompts = new ArrayList<>();
        for (JsonElement element : page.getAsJsonArray("directory")) {
            JsonObject prompt = element.getAsJsonObject();
            JsonObject row = new JsonObject();
            row.addProperty("type", "user");
            JsonObject message = new JsonObject();
            message.add("content", prompt.get("content"));
            row.add("message", message);
            ClaudeSession.Message parsed = parser.parseServerMessage(row);
            if (parsed != null) {
                prompts.add(new HistoryPrompt(prompt.get("turn").getAsInt(), prompt.get("id").getAsString(), parsed.content));
            }
        }
        return List.copyOf(prompts);
    }
}
