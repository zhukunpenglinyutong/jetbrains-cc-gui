package com.github.claudecodegui.provider.devin;

import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.cli.CliStatusDetector;
import com.github.claudecodegui.cli.CliToolId;
import com.github.claudecodegui.cli.CliToolStatus;
import com.github.claudecodegui.util.PlatformUtils;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.intellij.execution.configurations.PtyCommandLine;
import com.intellij.openapi.application.ApplicationManager;

import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.Reader;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Reads the account windows shown by the signed-in Devin CLI, independently of chat sessions. */
public final class DevinPlanUsageService {
    private static final int MAX_CHARS = 128 * 1024;
    private static final Pattern CONTROL = Pattern.compile("\033(?:\\[[0-?]*[ -/]*[@-~]|\\][^\007\033]*(?:\007|\033\\\\))");
    private static final Pattern USAGE_COMMAND = Pattern.compile("/usage\\h+Show session usage of credits / ACUs");
    private static final Pattern BANNER = Pattern.compile("\\x{00b7}\\h+(\\d{1,3}(?:\\.\\d+)?)% remaining\\h+\\((resets in [^\\r\\n)]+)\\)");
    private static final Pattern HEADER = Pattern.compile("(?m)^\\h*Usage\\h*\\R");
    private static final Pattern WINDOW = Pattern.compile(
            "(?im)^\\h*(Daily|Weekly)\\h+[^\\d\\r\\n%+<>.-]*?(\\d{1,3}(?:\\.\\d+)?)%\\h+used\\b([^\\r\\n]*)");
    private static final Pattern RESET = Pattern.compile("(?i)resets in\\h+((?:\\d{1,3}[dhms]\\b\\h*)+)");
    private static final Pattern UNIT = Pattern.compile("(\\d+)([dhms])");
    private static CompletableFuture<JsonObject> inFlight;

    private DevinPlanUsageService() {
    }

    /** Share a single short-lived terminal across concurrent requests from different IDE windows. */
    public static synchronized CompletableFuture<JsonObject> requestPlanUsage() {
        if (inFlight == null || inFlight.isDone()) {
            inFlight = CompletableFuture.supplyAsync(DevinPlanUsageService::probe,
                    task -> ApplicationManager.getApplication().executeOnPooledThread(task));
        }
        return inFlight;
    }

    private static JsonObject probe() {
        // The native IDE terminal would query a different login from a WSL bridge.
        if (NodeDetector.isWslPath(NodeDetector.getInstance().getCachedNodePath())) {
            return unavailable("unsupported");
        }
        CliToolStatus cli = CliStatusDetector.detectSingle(CliToolId.DEVIN);
        if (!cli.isInstalled() || cli.getPath() == null) {
            return unavailable("cli_missing");
        }
        try {
            return queryCli(cli.getPath());
        } catch (TimeoutException e) {
            return unavailable("timeout");
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return unavailable("query_failed");
        } catch (Exception e) {
            // Never forward terminal output, which can contain local paths and account details.
            return unavailable("query_failed");
        }
    }

    static JsonObject queryCli(String executable) throws Exception {
        PtyCommandLine cli = new PtyCommandLine(List.of(executable))
                .withConsoleMode(false).withInitialColumns(152).withInitialRows(50);
        cli.withWorkDirectory(PlatformUtils.getHomeDirectory());
        cli.withEnvironment("TERM", "xterm-256color");
        cli.withEnvironment("NO_COLOR", "1");
        Process process = cli.createProcess();
        OutputStream input = process.getOutputStream();
        Reader output = new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8);
        FutureTask<JsonObject> read = new FutureTask<>(() -> readUsage(output, input));
        Thread thread = new Thread(read, "devin-quota-terminal");
        thread.setDaemon(true);
        try {
            thread.start();
            return read.get(25, TimeUnit.SECONDS);
        } finally {
            read.cancel(true);
            try {
                send(input, "\003\003");
                process.waitFor(600, TimeUnit.MILLISECONDS);
            } catch (IOException ignored) {
                // The terminal may already have closed.
            } finally {
                if (process.isAlive()) {
                    process.destroyForcibly();
                }
                process.getInputStream().close();
                input.close();
            }
        }
    }

    private static void send(OutputStream input, String value) throws IOException {
        input.write(value.getBytes(StandardCharsets.US_ASCII));
        input.flush();
    }

    static JsonObject readUsage(Reader output, OutputStream input) throws IOException {
        char[] buffer = new char[4096];
        StringBuilder screen = new StringBuilder();
        boolean typed = false;
        boolean submitted = false;
        for (int size; (size = output.read(buffer)) != -1; ) {
            screen.append(buffer, 0, size);
            if (screen.length() > MAX_CHARS || Thread.currentThread().isInterrupted()) {
                break;
            }
            int cursor = screen.indexOf("\033[6n");
            if (cursor >= 0) {
                send(input, "\033[1;1R");
                screen.delete(cursor, cursor + 4);
            }
            String text = CONTROL.matcher(screen).replaceAll("");
            if (!typed && text.contains("Ask Devin to build features")) {
                send(input, "/usage");
                typed = true;
            } else if (typed && !submitted && USAGE_COMMAND.matcher(text).find()) {
                // ACP and --print do not advertise /usage. Only press Enter after
                // the interactive CLI identifies its built-in, never as a prompt.
                send(input, "\r");
                submitted = true;
            } else if (submitted) {
                Matcher header = HEADER.matcher(text);
                if (header.find() && (text.indexOf("in this session", header.end()) >= 0
                        || text.indexOf("Ask Devin to build features", header.end()) >= 0)) {
                    return parseWindows(text.substring(header.end()), System.currentTimeMillis());
                }
                if (text.contains("Timed out fetching account usage")) {
                    return startupReading(text, System.currentTimeMillis());
                }
            }
        }
        return unavailable("no_quota");
    }

    static JsonObject parseWindows(String panel, long now) {
        JsonArray windows = new JsonArray();
        Matcher match = WINDOW.matcher(panel);
        while (match.find()) {
            double used = Double.parseDouble(match.group(2));
            if (used > 100) {
                continue;
            }
            String period = "Daily".equalsIgnoreCase(match.group(1)) ? "1d" : "7d";
            windows.add(window(period, used, match.group(3), now));
        }
        if (windows.isEmpty()) {
            return unavailable("no_quota");
        }
        return snapshot(windows, now);
    }

    // The banner names no period. Never label this potentially cached reading daily or weekly.
    private static JsonObject startupReading(String text, long now) {
        Matcher banner = BANNER.matcher(text);
        if (!banner.find()) {
            return unavailable("timeout");
        }
        double remaining = Double.parseDouble(banner.group(1));
        if (remaining > 100) {
            return unavailable("timeout");
        }
        JsonArray windows = new JsonArray();
        windows.add(window("account", 100 - remaining, banner.group(2), now));
        JsonObject result = snapshot(windows, now);
        result.addProperty("stale", true);
        return result;
    }

    private static JsonObject window(String period, double used, String text, long now) {
        JsonObject window = new JsonObject();
        window.addProperty("id", period);
        window.addProperty("usedPct", used);
        Matcher reset = RESET.matcher(text);
        if (reset.find()) {
            long delay = resetDelay(reset.group(1));
            if (delay > 0) {
                window.addProperty("resetsAt", now + delay);
            }
        }
        return window;
    }

    private static JsonObject snapshot(JsonArray windows, long now) {
        JsonObject result = new JsonObject();
        result.addProperty("status", "ok");
        result.addProperty("fetchedAt", now);
        result.add("windows", windows);
        return result;
    }

    private static long resetDelay(String duration) {
        Matcher parts = UNIT.matcher(duration);
        long seconds = 0;
        while (parts.find()) {
            seconds += Long.parseLong(parts.group(1)) * switch (parts.group(2)) {
                case "d" -> 86400;
                case "h" -> 3600;
                case "m" -> 60;
                default -> 1;
            };
        }
        return TimeUnit.SECONDS.toMillis(seconds);
    }

    private static JsonObject unavailable(String reason) {
        JsonObject result = new JsonObject();
        result.addProperty("status", "unavailable");
        result.addProperty("reasonCode", reason);
        return result;
    }
}
