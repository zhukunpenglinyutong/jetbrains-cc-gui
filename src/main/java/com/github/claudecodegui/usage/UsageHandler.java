package com.github.claudecodegui.usage;

import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.util.ClaudeConfigDir;
import com.github.claudecodegui.util.CodexHomeResolver;
import com.google.gson.JsonParser;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.application.PathManager;
import com.intellij.openapi.fileChooser.FileChooserFactory;
import com.intellij.openapi.ide.CopyPasteManager;
import com.intellij.openapi.fileChooser.FileSaverDescriptor;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.util.concurrency.AppExecutorUtil;

import java.nio.file.*;
import java.util.concurrent.Executor;
import java.util.concurrent.atomic.AtomicReference;

import static com.github.claudecodegui.usage.UsageParser.Source;

public final class UsageHandler {
    // Queue overlapping windows on the shared IDE pool without blocking its other workers.
    private static final Executor SERIAL = AppExecutorUtil.createBoundedApplicationPoolExecutor("CC GUI usage", 1);
    private final HandlerContext context;
    private final AtomicReference<String> active = new AtomicReference<>();

    public UsageHandler(HandlerContext context) { this.context = context; }

    public void dispose() { active.set(null); }

    public void handle(String type, String content) {
        if (context.isDisposed()) {
            return;
        }
        try {
            dispatch(type, JsonParser.parseString(content).getAsJsonObject());
        } catch (IllegalArgumentException | IllegalStateException | com.google.gson.JsonParseException ignored) {
            // Never log webview payloads.
        }
    }

    private void dispatch(String type, com.google.gson.JsonObject args) {
        if (!args.has("id") || !args.get("id").isJsonPrimitive()) {
            return;
        }
        String id = args.get("id").getAsString();
        if (!id.matches("[a-zA-Z0-9-]{1,64}")) {
            return;
        }
        if (type.equals("usage_stop")) {
            active.updateAndGet(current -> id.equals(current) ? null : current);
            return;
        }
        var sender = context.captureJavaScriptExecutor();
        if (type.equals("usage_export")) {
            if (args.has("csv") && args.get("csv").isJsonPrimitive()) {
                exportCsv(args.get("csv").getAsString(), sender, id);
            } else if (args.has("png") && args.get("png").isJsonPrimitive()
                    && args.has("action") && args.get("action").isJsonPrimitive()) {
                exportImage(args.get("png").getAsString(), args.get("action").getAsString(), sender, id);
            } else {
                result(sender, id, false);
            }
            return;
        }
        if (args.has("source") && !args.get("source").isJsonPrimitive()) {
            return;
        }
        Source only = args.has("source") ? Source.valueOf(args.get("source").getAsString()) : null;
        active.set(id);
        long requested = System.currentTimeMillis();
        SERIAL.execute(() -> {
            if (!id.equals(active.get()) || context.isDisposed()) {
                return;
            }
            try {
                UsageScan scan = new UsageScan(roots(), () -> !id.equals(active.get()) || context.isDisposed(), update -> {
                    if (id.equals(active.get()) && !sender.send("window.onUsageStatistics?.('" + id + "'," + UsageCache.JSON.toJson(update) + ");")) {
                        active.compareAndSet(id, null);
                    }
                }, () -> NodeDetector.getInstance().getNodeExecutable());
                scan.run(only, requested);
            } catch (Exception e) {
                if (id.equals(active.get())) {
                    sender.send("window.onUsageStatistics?.('" + id + "',{phase:'failed'});");
                }
            } finally {
                active.compareAndSet(id, null);
            }
        });
    }

    private static UsageScan.Roots roots() {
        Path home = Path.of(NodeDetector.resolveHomeForFileOps());
        return new UsageScan.Roots(Path.of(PathManager.getSystemPath(),"ccgui-usage"),
                CodexHomeResolver.resolve(), ClaudeConfigDir.current(), home.resolve(".gemini"),
                configured("DSH_HOME", home.resolve(".dsh")),
                configured("XDG_DATA_HOME", home.resolve(".local/share")).resolve("opencode"));
    }

    private static Path configured(String name, Path fallback) {
        String value = System.getenv(name);
        return value != null && Path.of(value).isAbsolute() ? Path.of(value) : fallback;
    }

    private static void result(HandlerContext.JsSender sender, String id, Boolean ok) {
        sender.send("window.onUsageExport?.('" + id + "'," + ok + ");");
    }

    private void exportImage(String png, String action, HandlerContext.JsSender sender, String id) {
        if (!action.equals("copy") && !action.equals("save")) {
            result(sender, id, false);
            return;
        }
        AppExecutorUtil.getAppExecutorService().execute(() -> {
            try {
                UsageImage image = UsageImage.decode(png);
                if (action.equals("save")) {
                    save("png", image::save, sender, id);
                } else {
                    ApplicationManager.getApplication().invokeLater(() -> {
                        if (context.isDisposed()) {
                            return;
                        }
                        try {
                            CopyPasteManager.getInstance().setContents(image);
                            result(sender, id, true);
                        } catch (RuntimeException ignored) {
                            result(sender, id, false);
                        }
                    });
                }
            } catch (Exception ignored) {
                result(sender, id, false);
            }
        });
    }

    private void exportCsv(String csv, HandlerContext.JsSender sender, String id) {
        if (csv.length()>1_000_000 || !csv.lines().allMatch(line ->
                line.matches("\\d{4}-\\d\\d-\\d\\d,(All|Codex|Claude|Antigravity|DSH|Gemini|OpenCode)(,\\d*){5},[0-9.]*,\\d*"))) {
            result(sender, id, false);
            return;
        }
        save("csv", target -> Files.writeString(target,
                "\uFEFFDate,Source,Tokens,Input,Output,Cache,Reasoning,USD,Chats\r\n" + csv,
                StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING, LinkOption.NOFOLLOW_LINKS), sender, id);
    }

    @FunctionalInterface
    private interface Writer {
        void write(Path target) throws java.io.IOException;
    }

    private void save(String extension, Writer writer, HandlerContext.JsSender sender, String id) {
        ApplicationManager.getApplication().invokeLater(() -> {
            if (context.isDisposed()) {
                return;
            }
            try {
                var dialog = new FileSaverDescriptor("CC GUI · " + extension.toUpperCase(java.util.Locale.ROOT), "", extension);
                var file = FileChooserFactory.getInstance().createSaveFileDialog(dialog, context.getProject())
                        .save((VirtualFile) null, "ccgui-usage." + extension);
                if (file == null) {
                    result(sender, id, null);
                    return;
                }
                Path target = file.getFile().toPath();
                AppExecutorUtil.getAppExecutorService().execute(() -> {
                    try {
                        if (!target.toString().endsWith("." + extension)) {
                            result(sender, id, false);
                            return;
                        }
                        writer.write(target);
                        result(sender, id, true);
                    } catch (Exception ignored) {
                        result(sender, id, false);
                    }
                });
            } catch (RuntimeException ignored) {
                result(sender, id, false);
            }
        });
    }
}
