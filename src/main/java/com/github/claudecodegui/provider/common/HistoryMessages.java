package com.github.claudecodegui.provider.common;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;

/** Single-block messages shared by readers that restore Claude-compatible history. */
public final class HistoryMessages {
    private HistoryMessages() {
    }

    public static JsonObject userText(String text, String uuid) {
        return textMessage("user", "text", text, uuid);
    }

    public static JsonObject assistantText(String text, String uuid) {
        return textMessage("assistant", "text", text, uuid);
    }

    public static JsonObject assistantThinking(String text, String uuid) {
        return textMessage("assistant", "thinking", text, uuid);
    }

    private static JsonObject textMessage(String role, String kind, String text, String uuid) {
        JsonObject block = new JsonObject();
        block.addProperty("type", kind);
        block.addProperty(kind, text);
        // Text rows carry a uuid field even when unknown. Tool rows omit it.
        return singleBlock(role, uuid == null ? JsonNull.INSTANCE : new JsonPrimitive(uuid), block);
    }

    public static JsonObject toolUse(String id, String name, JsonObject input) {
        JsonObject block = new JsonObject();
        block.addProperty("type", "tool_use");
        block.addProperty("id", id);
        block.addProperty("name", name);
        block.add("input", input != null ? input : new JsonObject());
        return singleBlock("assistant", null, block);
    }

    public static JsonObject toolResult(String toolUseId, String text, boolean isError) {
        JsonObject block = new JsonObject();
        block.addProperty("type", "tool_result");
        block.addProperty("tool_use_id", toolUseId);
        block.addProperty("is_error", isError);
        block.addProperty("content", text != null ? text : "");
        return singleBlock("user", null, block);
    }

    private static JsonObject singleBlock(String role, JsonElement uuid, JsonObject block) {
        JsonObject root = new JsonObject();
        root.addProperty("type", role);
        if (uuid != null) {
            root.add("uuid", uuid);
        }
        JsonObject message = new JsonObject();
        message.addProperty("role", role);
        JsonArray content = new JsonArray();
        content.add(block);
        message.add("content", content);
        root.add("message", message);
        return root;
    }
}
