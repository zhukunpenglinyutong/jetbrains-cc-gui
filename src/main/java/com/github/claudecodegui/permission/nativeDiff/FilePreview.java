package com.github.claudecodegui.permission.nativeDiff;

import com.google.gson.JsonObject;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Reconstructs a native proposal in memory; never writes the target file. */
public record FilePreview(Path path, String before, String after, boolean existed,
                          Path realRoot, Path realPath) {
    private static final Pattern HUNK = Pattern.compile(
            "^@@ -(\\d+)(?:,(\\d+))? \\+(\\d+)(?:,(\\d+))? @@.*$");

    public static FilePreview read(Path root, JsonObject change) throws Exception {
        root = root.toAbsolutePath().normalize();
        Path realRoot = root.toRealPath();
        Path path = root.resolve(required(change, "path")).normalize();
        require(path.startsWith(root), "文件位于工作目录外");
        require(inside(path, realRoot), "文件链接指向工作目录外");
        JsonObject kindObject = change.has("kind") && change.get("kind").isJsonObject()
                ? change.getAsJsonObject("kind") : change;
        for (String key : List.of("movePath", "move_path", "newPath")) {
            require(text(change, key).isEmpty() && text(kindObject, key).isEmpty(), "暂不支持移动文件预览");
        }
        String kind = kindObject == change ? required(change, "kind") : required(kindObject, "type");
        require(List.of("add", "update", "delete").contains(kind), "未知变更类型");
        boolean exists = Files.exists(path);
        require(!exists || Files.isRegularFile(path), "目标不是普通文件");
        require("add".equals(kind) != exists, "文件存在状态与补丁不符");
        String before = exists ? Files.readString(path) : "";
        String after;
        if (!"update".equals(kind) && (hasText(change, "content") || hasText(change, "diff"))) {
            // Native add/delete carries literal whole-file content in diff.
            String content = hasText(change, "content") ? text(change, "content") : text(change, "diff");
            require(!"delete".equals(kind) || before.equals(content), "待删除文件与预览不符");
            after = "add".equals(kind) ? content : "";
        } else {
            after = apply(before, required(change, hasText(change, "diff") ? "diff" : "unified_diff"));
            require(!"delete".equals(kind) || after.isEmpty(), "删除补丁没有移除完整文件");
        }
        return new FilePreview(path, before, after, exists, realRoot, exists ? path.toRealPath() : null);
    }

    public boolean unchanged() {
        try {
            return inside(path, realRoot) && existed == Files.exists(path)
                    && (!existed || Files.isRegularFile(path) && path.toRealPath().equals(realPath)
                    && before.equals(Files.readString(path)));
        } catch (Exception ignored) {
            return false;
        }
    }

    private static boolean inside(Path path, Path realRoot) throws Exception {
        Path ancestor = path;
        while (ancestor != null && !Files.exists(ancestor, LinkOption.NOFOLLOW_LINKS)) {
            ancestor = ancestor.getParent();
        }
        return ancestor != null && ancestor.toRealPath().startsWith(realRoot);
    }

    /** Applies unified hunks only when coordinates and source context match. */
    public static String apply(String before, String patch) {
        String normalized = before.replace("\r\n", "\n");
        List<String> source = lines(normalized), output = new ArrayList<>();
        String[] changes = patch.replace("\r\n", "\n").split("\n", -1);
        int cursor = 0;
        boolean found = false, newline = normalized.endsWith("\n");
        for (int i = 0; i < changes.length; i++) {
            Matcher hunk = HUNK.matcher(changes[i]);
            if (!hunk.matches()) {
                if (!found && (changes[i].startsWith("--- ") || changes[i].startsWith("+++ ")
                        || changes[i].startsWith("diff ") || changes[i].startsWith("index ")
                        || changes[i].isEmpty())) continue;
                if (changes[i].isEmpty() && i == changes.length - 1) continue;
                throw new IllegalArgumentException("无法识别补丁");
            }
            found = true;
            int oldCount = hunk.group(2) == null ? 1 : Integer.parseInt(hunk.group(2));
            int newCount = hunk.group(4) == null ? 1 : Integer.parseInt(hunk.group(4));
            int start = Integer.parseInt(hunk.group(1));
            int target = oldCount == 0 ? start : start - 1;
            require(target >= cursor && target <= source.size(), "补丁位置无效");
            output.addAll(source.subList(cursor, target));
            cursor = target;
            int newStart = Integer.parseInt(hunk.group(3));
            require(output.size() == (newCount == 0 ? newStart : newStart - 1), "新文件行号不符");
            int oldRead = 0, newRead = 0;
            while (i + 1 < changes.length && !changes[i + 1].startsWith("@@")) {
                String line = changes[++i];
                if (line.isEmpty() && i == changes.length - 1) break;
                if (line.equals("\\ No newline at end of file")) continue;
                require(!line.isEmpty() && " +-".indexOf(line.charAt(0)) >= 0, "补丁行无效");
                char prefix = line.charAt(0);
                String value = line.substring(1);
                if (prefix != '+') {
                    require(cursor < source.size() && source.get(cursor).equals(value), "补丁上下文不符");
                    cursor++;
                    oldRead++;
                }
                if (prefix != '-') {
                    output.add(value);
                    newRead++;
                    newline = !(i + 1 < changes.length
                            && changes[i + 1].equals("\\ No newline at end of file"));
                }
            }
            require(oldRead == oldCount && newRead == newCount, "补丁行数不符");
        }
        require(found, "缺少完整补丁");
        if (cursor < source.size()) newline = normalized.endsWith("\n");
        output.addAll(source.subList(cursor, source.size()));
        String after = String.join("\n", output) + (!output.isEmpty() && newline ? "\n" : "");
        return before.contains("\r\n") ? after.replace("\n", "\r\n") : after;
    }

    private static List<String> lines(String text) {
        if (text.isEmpty()) return List.of();
        List<String> result = new ArrayList<>(Arrays.asList(text.split("\n", -1)));
        if (text.endsWith("\n")) result.remove(result.size() - 1);
        return result;
    }

    static String text(JsonObject object, String field) {
        return hasText(object, field) ? object.get(field).getAsString() : "";
    }

    private static boolean hasText(JsonObject object, String field) {
        return object.has(field) && object.get(field).isJsonPrimitive()
                && object.getAsJsonPrimitive(field).isString();
    }

    private static String required(JsonObject object, String field) {
        require(hasText(object, field), "缺少字段：" + field);
        return text(object, field);
    }

    private static void require(boolean condition, String message) {
        if (!condition) throw new IllegalArgumentException(message);
    }
}
