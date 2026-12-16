package com.github.claudecodegui.usage;

import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.util.ClaudeConfigDir;
import com.github.claudecodegui.util.CodexHomeResolver;
import com.google.gson.JsonParser;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.application.PathManager;
import com.intellij.openapi.fileChooser.FileChooserFactory;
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
                export(args.get("csv").getAsString(), sender, id);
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

    private void export(String csv, HandlerContext.JsSender sender, String id) {
        if (csv.length()>1_000_000 || !csv.lines().allMatch(line ->
                line.matches("\\d{4}-\\d\\d-\\d\\d,(All|Codex|Claude|Antigravity|DSH|Gemini|OpenCode)(,\\d*){5},[0-9.]*,\\d*"))) {
            return;
        }
        ApplicationManager.getApplication().invokeLater(() -> {
            if (context.isDisposed()) {
                return;
            }
            var dialog = new FileSaverDescriptor("CC GUI · CSV", "", "csv");
            var file = FileChooserFactory.getInstance().createSaveFileDialog(dialog, context.getProject())
                    .save((VirtualFile)null,"ccgui-usage.csv");
            if (file == null) {
                return;
            }
            AppExecutorUtil.getAppExecutorService().execute(() -> {
                boolean saved = false;
                try {
                    Path target = file.getFile().toPath();
                    if (target.toString().endsWith(".csv")) {
                        Files.writeString(target,"\uFEFFDate,Source,Tokens,Input,Output,Cache,Reasoning,USD,Chats\r\n" + csv,
                                StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING, LinkOption.NOFOLLOW_LINKS);
                        saved = true;
                    }
                } catch (Exception ignored) { }
                sender.send("window.onUsageExport?.('" + id + "'," + saved + ");");
            });
        });
    }
}
