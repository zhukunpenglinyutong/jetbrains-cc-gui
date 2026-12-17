package com.github.claudecodegui.dependency;

import com.github.claudecodegui.bridge.EnvironmentConfigurator;
import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.model.NodeDetectionResult;
import com.github.claudecodegui.util.PlatformUtils;
import com.github.claudecodegui.util.WslPathUtil;
import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.intellij.openapi.diagnostic.Logger;

import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.InputStream;
import java.io.ByteArrayOutputStream;
import java.io.Reader;
import java.io.Writer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Consumer;
import java.util.function.Predicate;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * SDK dependency manager.
 * Manages SDK installations under the ~/.codemoss/dependencies/ directory.
 */
public class DependencyManager {

    private static final Logger LOG = Logger.getInstance(DependencyManager.class);
    private static final String DEPS_DIR_NAME = "dependencies";
    private static final String MANIFEST_FILE = "manifest.json";
    private static final String INSTALLED_MARKER = ".installed";
    // Every chat window installs into the same dependencies directory, so installs of one SDK
    // (e.g. the chat's update button and the Dependencies page) run one after another.
    private static final Map<SdkDefinition, ReentrantLock> INSTALL_LOCKS = new ConcurrentHashMap<>();
    /** Deadline for one npm install attempt; the process tree is killed when it passes. */
    private static final long INSTALL_ATTEMPT_TIMEOUT_MILLIS = TimeUnit.MINUTES.toMillis(3);
    /**
     * Longer than the worst case of a running install (about 17 min: three 3-minute attempts plus
     * bounded cache repair before and between them), so a waiter only gives up on a stuck one.
     */
    private static final long INSTALL_LOCK_WAIT_MILLIS = TimeUnit.MINUTES.toMillis(20);

    private final Gson gson;
    private final NodeDetector nodeDetector;
    private final EnvironmentConfigurator envConfigurator;
    /** Caches resolved WSL npm paths keyed by node path. Populated lazily on first lookup. */
    private final Map<String, WslNpm> wslNpmPathCache = new ConcurrentHashMap<>();

    /** A resolved WSL npm path and whether it runs directly rather than through the configured node. */
    record WslNpm(String path, boolean runDirectly) {
    }

    public DependencyManager() {
        this.gson = new GsonBuilder().setPrettyPrinting().create();
        // Use shared NodeDetector instance (singleton pattern)
        this.nodeDetector = NodeDetector.getInstance();
        this.envConfigurator = new EnvironmentConfigurator();
    }

    public DependencyManager(NodeDetector nodeDetector) {
        this.gson = new GsonBuilder().setPrettyPrinting().create();
        this.nodeDetector = nodeDetector;
        this.envConfigurator = new EnvironmentConfigurator();
    }

    /**
     * Returns the root dependencies directory path (~/.codemoss/dependencies/).
     *
     * <p>When the active Node.js executable is a WSL path (Unix-style on Windows), the
     * directory is rooted inside the WSL filesystem so that both the Windows JVM and the
     * WSL node process (which resolves {@code os.homedir()} to the Linux home) refer to the
     * same physical location.  The WSL home is obtained as a Windows UNC path via
     * {@link NodeDetector#resolveWslHomeUncPath()} so that {@link java.nio.file.Files}
     * operations work from the Windows side.  Falls back to the Windows home directory if
     * the UNC lookup fails.
     */
    public Path getDependenciesDir() {
        String nodePath = nodeDetector.findNodeExecutable();
        if (NodeDetector.isWslPath(nodePath)) {
            String wslHomeUnc = NodeDetector.resolveWslHomeUncPath();
            if (wslHomeUnc != null && !wslHomeUnc.isEmpty()) {
                return Paths.get(wslHomeUnc, ".codemoss", DEPS_DIR_NAME);
            }
            LOG.warn("[DependencyManager] WSL node detected but could not resolve WSL home UNC path; "
                    + "falling back to Windows home. SDK may not be found by the WSL node process.");
        }
        return Paths.get(PlatformUtils.getHomeDirectory(), ".codemoss", DEPS_DIR_NAME);
    }

    /**
     * Returns the installation directory for a given SDK.
     */
    public Path getSdkDir(String sdkId) {
        return getDependenciesDir().resolve(sdkId);
    }

    /**
     * Returns the node_modules directory for a given SDK.
     */
    public Path getSdkNodeModulesDir(String sdkId) {
        return getSdkDir(sdkId).resolve("node_modules");
    }

    /**
     * Checks whether an SDK is installed.
     */
    public boolean isInstalled(String sdkId) {
        SdkDefinition sdk = SdkDefinition.fromId(sdkId);
        if (sdk == null) {
            return false;
        }

        // Check if the main package (or a reusable legacy package) exists in node_modules
        Path packageDir = findInstalledPackageDir(getSdkNodeModulesDir(sdkId), sdk);
        if (packageDir == null) {
            return false;
        }

        // If the package exists but the .installed marker file is missing, create it automatically.
        // This handles the case where the user ran npm install manually.
        Path sdkDir = getSdkDir(sdkId);
        Path markerFile = sdkDir.resolve(INSTALLED_MARKER);
        if (!Files.exists(markerFile)) {
            try {
                String version = readPackageVersion(packageDir);
                Files.writeString(markerFile, version != null ? version : "unknown");
                LOG.info("[DependencyManager] Created missing marker file for manually installed SDK: " + sdkId);
            } catch (Exception e) {
                LOG.warn("[DependencyManager] Failed to create marker file: " + e.getMessage());
            }
        }

        return true;
    }

    /**
     * Reads the version from an already-resolved package directory.
     */
    private String readPackageVersion(Path packageDir) {
        Path packageJson = packageDir.resolve("package.json");
        if (!Files.exists(packageJson)) {
            return null;
        }

        try (Reader reader = Files.newBufferedReader(packageJson, StandardCharsets.UTF_8)) {
            JsonObject json = JsonParser.parseReader(reader).getAsJsonObject();
            if (json.has("version")) {
                return json.get("version").getAsString();
            }
        } catch (Exception e) {
            LOG.warn("[DependencyManager] Failed to read version from package.json: " + e.getMessage());
        }

        return null;
    }

    /**
     * Returns the path of a package within node_modules.
     */
    private Path getPackageDir(String sdkId, String npmPackage) {
        // @scope/package -> node_modules/@scope/package
        String[] parts = npmPackage.split("/");
        Path nodeModules = getSdkNodeModulesDir(sdkId);
        Path packagePath = nodeModules;
        for (String part : parts) {
            packagePath = packagePath.resolve(part);
        }
        return packagePath;
    }

    /**
     * Resolves the directory that satisfies an SDK dependency inside the given
     * node_modules root. Returns null when none exists.
     */
    static Path findInstalledPackageDir(Path sdkNodeModulesDir, SdkDefinition sdk) {
        if (sdkNodeModulesDir == null || sdk == null) {
            return null;
        }
        Path mainDir = resolvePackagePath(sdkNodeModulesDir, sdk.getNpmPackage());
        return Files.exists(mainDir) ? mainDir : null;
    }

    private static Path resolvePackagePath(Path nodeModulesDir, String npmPackage) {
        String[] parts = npmPackage.split("/");
        Path packagePath = nodeModulesDir;
        for (String part : parts) {
            packagePath = packagePath.resolve(part);
        }
        return packagePath;
    }

    /**
     * Returns the installed version.
     */
    public String getInstalledVersion(String sdkId) {
        SdkDefinition sdk = SdkDefinition.fromId(sdkId);
        if (sdk == null) {
            return null;
        }
        Path packageDir = findInstalledPackageDir(getSdkNodeModulesDir(sdkId), sdk);
        if (packageDir == null) {
            return null;
        }
        return readPackageVersion(packageDir);
    }

    /**
     * Fetches the latest version from the NPM Registry.
     */
    public String getLatestVersion(String sdkId) {
        SdkDefinition sdk = SdkDefinition.fromId(sdkId);
        if (sdk == null) {
            return null;
        }

        try {
            String nodePath = nodeDetector.findNodeExecutable();
            String npmPath = getNpmPath(nodePath);

            return queryRegistry(nodePath, npmPath, "view", sdk.getNpmPackage(), "version").trim();
        } catch (Exception e) {
            LOG.warn("[DependencyManager] Failed to get latest version: " + e.getMessage());
        }

        return null;
    }

    /** Use the configured registry, ignoring project npmrc files and disabling background retries. */
    String queryCliVersion(String packageName) {
        try {
            String nodePath = nodeDetector.findNodeExecutable();
            return queryRegistry(nodePath, getNpmPath(nodePath), "view", packageName + "@latest", "version",
                    "--global", "--ignore-scripts", "--no-update-notifier", "--fetch-retries=0",
                    "--fetch-timeout=8000", "--loglevel=error").trim();
        } catch (Exception e) {
            LOG.debug("[DependencyManager] CLI update check unavailable", e);
            return null;
        }
    }

    public List<String> getAvailableVersions(String sdkId) {
        return getVersionInfo(sdkId).versions();
    }

    public record VersionQueryResult(List<String> versions, String latestVersion, String error) { }

    /** Fetches the list and latest tag together, without presenting bundled recommendations as remote versions. */
    public VersionQueryResult getVersionInfo(String sdkId) {
        SdkDefinition sdk = SdkDefinition.fromId(sdkId);
        if (sdk == null) {
            return new VersionQueryResult(List.of(), null, "UNKNOWN_SDK");
        }
        try {
            String nodePath = nodeDetector.findNodeExecutable();
            String npmPath = getNpmPath(nodePath);
            return parseVersionInfo(queryRegistry(nodePath, npmPath, "view", sdk.getNpmPackage(), "versions", "dist-tags.latest", "--json"));
        } catch (Exception e) {
            String code = e.getMessage();
            if (code == null || !code.matches("NPM_QUERY_(?:TIMEOUT|INVALID_RESPONSE|EXIT_[0-9]+(?:: [A-Z0-9_]+)?)")) {
                code = "NPM_QUERY_FAILED";
            }
            LOG.warn("[DependencyManager] Failed to get available versions: " + code);
            return new VersionQueryResult(List.of(), null, code);
        }
    }

    static VersionQueryResult parseVersionInfo(String output) throws IOException {
        try {
            // npm 12 wraps the multi-field object in an array
            // (`[{"versions": [...], "dist-tags.latest": "..."}]`), while older npm
            // prints the object itself. Unwrap single-element arrays so both shapes
            // reach the same object; any other array still fails as invalid.
            com.google.gson.JsonElement element = JsonParser.parseString(output);
            while (element.isJsonArray() && element.getAsJsonArray().size() == 1) {
                element = element.getAsJsonArray().get(0);
            }
            JsonObject metadata = element.getAsJsonObject();
            List<String> versions = parseVersionList(metadata.get("versions").toString());
            if (versions.isEmpty()) {
                throw new IOException("NPM_QUERY_INVALID_RESPONSE");
            }
            String latest = metadata.has("dist-tags.latest") ? metadata.get("dist-tags.latest").getAsString() : null;
            return new VersionQueryResult(versions, versions.contains(latest) ? latest : null, null);
        } catch (RuntimeException error) {
            throw new IOException("NPM_QUERY_INVALID_RESPONSE", error);
        }
    }

    private String queryRegistry(String nodePath, String npmPath, String... arguments) throws Exception {
        ProcessBuilder builder = new ProcessBuilder(buildNpmCommand(npmInvocation(nodePath, npmPath), arguments));
        configureProcessEnvironment(builder);
        String cache = getDependenciesDir().resolve(".npm-query-cache").toString();
        if (NodeDetector.isWslPath(nodePath)) {
            cache = WslPathUtil.convertToWslPath(cache);
        }
        return runNpmQueryWithCacheFallback(builder, 30_000, cache);
    }

    /** Retry cache access failures once using plugin-owned storage, preserving registry/auth/proxy settings. */
    static String runNpmQueryWithCacheFallback(ProcessBuilder builder, long timeoutMillis, String cache) throws Exception {
        long started = System.nanoTime();
        try {
            return runNpmQuery(builder, timeoutMillis);
        } catch (IOException error) {
            if (error.getMessage() == null || !error.getMessage().matches("NPM_QUERY_EXIT_[0-9]+: (?:EPERM|EACCES)")) {
                throw error;
            }
            long remaining = timeoutMillis - TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started);
            if (remaining <= 0) {
                throw new IOException("NPM_QUERY_TIMEOUT");
            }
            builder.command().add("--cache=" + cache);
            return runNpmQuery(builder, remaining);
        }
    }

    public List<String> getFallbackVersions(String sdkId) {
        SdkDefinition sdk = SdkDefinition.fromId(sdkId);
        if (sdk == null) {
            return Collections.emptyList();
        }
        return sdk.getFallbackVersions();
    }

    /** Drains both pipes while enforcing the deadline, including a stalled npm registry request. */
    static String runNpmQuery(ProcessBuilder builder, long timeoutMillis) throws Exception {
        return runProcess(builder, timeoutMillis, "NPM_QUERY");
    }

    static String runProcess(ProcessBuilder builder, long timeoutMillis, String operation) throws Exception {
        return runProcess(builder, timeoutMillis, operation, true);
    }

    /** @param killOnTimeout false stops waiting but lets a step that must not be cut short finish on its own */
    static String runProcess(ProcessBuilder builder, long timeoutMillis, String operation, boolean killOnTimeout) throws Exception {
        Process process = builder.start();
        CompletableFuture<String> stdout = drainQueryOutput(process.getInputStream());
        CompletableFuture<String> stderr = drainQueryOutput(process.getErrorStream());
        try {
            process.getOutputStream().close();
            if (!process.waitFor(timeoutMillis, TimeUnit.MILLISECONDS)) {
                throw new IOException(operation + "_TIMEOUT");
            }
            String output = stdout.get(2, TimeUnit.SECONDS);
            String diagnostic = stderr.get(2, TimeUnit.SECONDS);
            if (process.exitValue() != 0) {
                Matcher code = Pattern.compile("npm (?:ERR!|error) code ([A-Z0-9_]+)").matcher(diagnostic);
                String reason = diagnostic.strip();
                // Keep the message stable for callers; the trimmed tail of stderr is only for logs.
                throw new IOException(operation + "_EXIT_" + process.exitValue() + (code.find() ? ": " + code.group(1) : ""),
                        reason.isEmpty() ? null : new IOException(reason.substring(Math.max(0, reason.length() - 2000))));
            }
            return output;
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw error;
        } finally {
            // A process left running keeps its pipes drained so it never fails on a closed stream.
            if (killOnTimeout || !process.isAlive()) {
                if (process.isAlive()) {
                    process.descendants().forEach(ProcessHandle::destroyForcibly);
                    process.destroyForcibly();
                }
                process.getInputStream().close();
                process.getErrorStream().close();
            }
        }
    }

    private static CompletableFuture<String> drainQueryOutput(InputStream input) {
        CompletableFuture<String> result = new CompletableFuture<>();
        Thread reader = new Thread(() -> {
            try (input; ByteArrayOutputStream output = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[8192];
                int read;
                while ((read = input.read(buffer)) != -1) {
                    // Keep draining noisy stderr without retaining unbounded diagnostics.
                    output.write(buffer, 0, Math.min(read, Math.max(0, 1024 * 1024 - output.size())));
                }
                result.complete(output.toString(StandardCharsets.UTF_8));
            } catch (IOException error) {
                result.completeExceptionally(error);
            }
        }, "ccgui-process-output");
        reader.setDaemon(true);
        reader.start();
        return result;
    }

    /**
     * Checks whether an update is available.
     */
    public UpdateInfo checkForUpdates(String sdkId) {
        SdkDefinition sdk = SdkDefinition.fromId(sdkId);
        if (sdk == null) {
            return UpdateInfo.error(sdkId, "Unknown SDK", "Unknown SDK: " + sdkId);
        }

        if (!isInstalled(sdkId)) {
            return UpdateInfo.error(sdkId, sdk.getDisplayName(), "SDK not installed");
        }

        String currentVersion = getInstalledVersion(sdkId);
        if (currentVersion == null) {
            return UpdateInfo.error(sdkId, sdk.getDisplayName(), "Cannot read installed version");
        }

        String latestVersion = getLatestVersion(sdkId);
        if (latestVersion == null) {
            return UpdateInfo.error(sdkId, sdk.getDisplayName(), "Cannot fetch latest version");
        }

        if (compareVersions(currentVersion, latestVersion) < 0) {
            return UpdateInfo.updateAvailable(sdkId, sdk.getDisplayName(), currentVersion, latestVersion);
        }

        return UpdateInfo.noUpdate(sdkId, sdk.getDisplayName(), currentVersion);
    }

    /**
     * Installs an SDK (asynchronous).
     */
    public CompletableFuture<InstallResult> installSdk(String sdkId, Consumer<String> logCallback) {
        return CompletableFuture.supplyAsync(() -> installSdkSync(sdkId, logCallback));
    }

    /**
     * Installs an SDK (synchronous).
     */
    public InstallResult installSdkSync(String sdkId, Consumer<String> logCallback) {
        return installSdkSync(sdkId, null, logCallback);
    }

    /**
     * Installs an SDK at a requested version (synchronous). Waits while another install of the
     * same SDK is running so two npm installs never write the same directory at once.
     */
    public InstallResult installSdkSync(String sdkId, String requestedVersion, Consumer<String> logCallback) {
        return installSdkSync(sdkId, requestedVersion, logCallback, INSTALL_LOCK_WAIT_MILLIS);
    }

    /**
     * @param lockWaitMillis how long to wait for a running install of the same SDK before giving up
     */
    InstallResult installSdkSync(String sdkId, String requestedVersion, Consumer<String> logCallback,
                                 long lockWaitMillis) {
        SdkDefinition sdk = SdkDefinition.fromId(sdkId);
        if (sdk == null) {
            return InstallResult.failure(sdkId, "Unknown SDK: " + sdkId, "");
        }

        ReentrantLock lock = installLock(sdk);
        if (!lock.tryLock()) {
            if (logCallback != null) {
                logCallback.accept("Waiting for another installation of " + sdk.getDisplayName() + " to finish...");
            }
            try {
                if (!lock.tryLock(lockWaitMillis, TimeUnit.MILLISECONDS)) {
                    return InstallResult.failure(sdkId, "Another installation of " + sdk.getDisplayName()
                            + " is still running. Try again after it finishes.", "");
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return InstallResult.failure(sdkId, "Installation interrupted", "");
            }
        }
        try {
            return installSdkLocked(sdk, sdkId, requestedVersion, logCallback);
        } finally {
            lock.unlock();
        }
    }

    static ReentrantLock installLock(SdkDefinition sdk) {
        return INSTALL_LOCKS.computeIfAbsent(sdk, key -> new ReentrantLock());
    }

    private InstallResult installSdkLocked(SdkDefinition sdk, String sdkId, String requestedVersion,
                                           Consumer<String> logCallback) {

        StringBuilder logs = new StringBuilder();
        Consumer<String> log = (msg) -> {
            logs.append(msg).append("\n");
            if (logCallback != null) {
                logCallback.accept(msg);
            }
        };

        try {
            log.accept("Starting installation of " + sdk.getDisplayName() + "...");

            // 1. Check the Node.js environment
            String nodePath = nodeDetector.findNodeExecutable();
            if (nodePath == null || "node".equals(nodePath)) {
                String version = nodeDetector.verifyNodePath("node");
                if (version == null) {
                    return InstallResult.failure(sdkId,
                            "Node.js not found. Please configure Node.js path in Settings > Basic.",
                            logs.toString());
                }
            }
            log.accept("Using Node.js: " + nodePath);

            String npmPath = getNpmPath(nodePath);
            List<String> npmInvocation = npmInvocation(nodePath, npmPath);
            log.accept("Using npm: " + String.join(" ", npmInvocation));

            // 2. Create the SDK directory
            Path sdkDir = getSdkDir(sdkId);

            // Path safety check: ensure sdkDir is within the expected dependencies directory to prevent path traversal attacks
            Path normalizedSdkDir = sdkDir.normalize().toAbsolutePath();
            Path normalizedDepsDir = getDependenciesDir().normalize().toAbsolutePath();
            if (!normalizedSdkDir.startsWith(normalizedDepsDir)) {
                return InstallResult.failure(sdkId,
                        "Security error: SDK directory path is outside dependencies directory",
                        logs.toString());
            }

            Files.createDirectories(sdkDir);
            log.accept("Created directory: " + sdkDir);

            // 3. Create package.json
            createPackageJson(sdkDir, sdk);
            log.accept("Created package.json");

            // 4. Pre-check npm cache permissions
            log.accept("Checking npm cache permissions...");
            if (!NpmPermissionHelper.checkCachePermission()) {
                log.accept("⚠️ Warning: npm cache may have permission issues, attempting to fix...");

                // Try to clean the cache
                if (NpmPermissionHelper.cleanNpmCache(npmInvocation)) {
                    log.accept("✓ npm cache cleaned successfully");
                } else if (NpmPermissionHelper.forceDeleteCache()) {
                    log.accept("✓ npm cache directory deleted successfully");
                } else {
                    log.accept("⚠️ Warning: Could not clean cache automatically, will try installation anyway");
                }
            }

            // 5. Run npm install (with retry mechanism)
            String normalizedRequestedVersion = normalizeRequestedVersion(requestedVersion);
            List<String> packages = buildPackageSpecs(sdk, normalizedRequestedVersion);
            int maxRetries = 2;
            InstallResult lastResult = null;
            boolean installed = false;

            for (int attempt = 0; attempt <= maxRetries; attempt++) {
                if (attempt > 0) {
                    log.accept("\n🔄 Retry attempt " + attempt + "/" + maxRetries + "...");
                }

                log.accept("Running npm install...");
                boolean isWsl = NodeDetector.isWslPath(nodePath);
                // Pass the WSL Unix path as a raw String — wrapping it in Paths.get() on
                // Windows would convert forward slashes to backslashes (e.g. /home/foo →
                // \home\foo), which WSL npm cannot resolve as a Linux absolute path.
                String prefix = isWsl
                        ? NodeDetector.convertToWslPath(normalizedSdkDir.toString())
                        : normalizedSdkDir.toString();
                List<String> command = buildInstallCommand(npmInvocation, prefix, packages, attempt);
                log.accept("Command: " + String.join(" ", command));

                ProcessBuilder pb = new ProcessBuilder(command);
                pb.directory(sdkDir.toFile());
                pb.redirectErrorStream(true);
                configureProcessEnvironment(pb);

                // Streams the output into the log while enforcing the deadline.
                NpmInstallRunner.Outcome outcome = NpmInstallRunner.run(pb, INSTALL_ATTEMPT_TIMEOUT_MILLIS, log);
                if (outcome.timedOut()) {
                    lastResult = InstallResult.failure(sdkId,
                            "Installation timed out (3 minutes)", logs.toString());
                    if (isWsl) {
                        // Killing wsl.exe may leave npm running inside Linux; a retry would
                        // race it in the same install folder.
                        break;
                    }
                    continue; // Retry
                }

                int exitCode = outcome.exitCode();
                if (exitCode == 0) {
                    // Installation succeeded, proceed to next steps
                    installed = true;
                    break;
                }

                // Installation failed, record the result
                String logsStr = logs.toString();
                lastResult = InstallResult.failure(sdkId,
                        "npm install failed with exit code: " + exitCode, logsStr);

                // If this is the last attempt, do not retry
                if (attempt == maxRetries) {
                    // Append troubleshooting suggestions
                    String solution = NpmPermissionHelper.generateErrorSolution(logsStr);
                    return InstallResult.failure(sdkId,
                            lastResult.getErrorMessage() + solution,
                            lastResult.getLogs());
                }

                // Detect error type and attempt to fix
                boolean fixed = false;
                if (NpmPermissionHelper.hasPermissionError(logsStr) ||
                            NpmPermissionHelper.hasCacheError(logsStr)) {

                    log.accept("⚠️ Detected npm cache/permission error, attempting to fix...");

                    // Strategy 1: Clean the cache
                    if (NpmPermissionHelper.cleanNpmCache(npmInvocation)) {
                        log.accept("✓ Cache cleaned, will retry");
                        fixed = true;
                    } else if (NpmPermissionHelper.forceDeleteCache()) {
                        log.accept("✓ Cache deleted, will retry");
                        fixed = true;
                    }

                    // Strategy 2: Fix permissions (Unix only)
                    if (!fixed && !PlatformUtils.isWindows()) {
                        log.accept("Attempting to fix cache ownership (may require password)...");
                        if (NpmPermissionHelper.fixCacheOwnership()) {
                            log.accept("✓ Ownership fixed, will retry");
                            fixed = true;
                        }
                    }
                }

                if (!fixed) {
                    log.accept("⚠️ Could not auto-fix the issue, will retry with --force flag");
                }

                // Brief delay before retrying
                try {
                    Thread.sleep(1000);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    return InstallResult.failure(sdkId, "Installation interrupted", logs.toString());
                }
            }

            if (!installed) {
                // Every attempt timed out; report it instead of falling through to success.
                return lastResult != null
                        ? lastResult
                        : InstallResult.failure(sdkId, "npm install did not complete", logs.toString());
            }

            // 6. Create the installation marker file
            String installedVersion = getInstalledVersion(sdkId);
            Path markerFile = sdkDir.resolve(INSTALLED_MARKER);
            Files.writeString(markerFile, installedVersion != null ? installedVersion : "unknown");

            // 7. Update the manifest
            updateManifest(sdkId, installedVersion);

            log.accept("Installation completed successfully!");
            log.accept("Installed version: " + installedVersion);

            return InstallResult.success(sdkId, installedVersion, logs.toString());

        } catch (Exception e) {
            LOG.error("[DependencyManager] Installation failed: " + e.getMessage(), e);
            log.accept("ERROR: " + e.getMessage());
            return InstallResult.failure(sdkId, e.getMessage(), logs.toString());
        }
    }

    /**
     * Uninstalls an SDK.
     *
     * @return true if the uninstallation completed fully, false if some files failed to delete
     */
    public boolean uninstallSdk(String sdkId) {
        try {
            Path sdkDir = getSdkDir(sdkId);
            if (!Files.exists(sdkDir)) {
                return true;
            }

            // Recursively delete the directory and collect paths that failed to delete
            List<Path> failedPaths = deleteDirectory(sdkDir);

            // Update the manifest
            removeFromManifest(sdkId);

            if (failedPaths.isEmpty()) {
                LOG.info("[DependencyManager] Uninstalled SDK completely: " + sdkId);
                return true;
            } else {
                // Some files failed to delete; log a warning but still return success (manifest is already updated)
                LOG.warn("[DependencyManager] Uninstalled SDK with " + failedPaths.size() +
                                 " files failed to delete: " + sdkId);
                return true; // Still return true because the SDK is functionally uninstalled
            }
        } catch (Exception e) {
            LOG.error("[DependencyManager] Failed to uninstall SDK: " + e.getMessage(), e);
            return false;
        }
    }

    /**
     * Returns the status of all SDKs.
     */
    public JsonObject getAllSdkStatus() {
        JsonObject result = new JsonObject();

        for (SdkDefinition sdk : SdkDefinition.values()) {
            JsonObject status = new JsonObject();
            boolean installed = isInstalled(sdk.getId());

            status.addProperty("id", sdk.getId());
            status.addProperty("name", sdk.getDisplayName());
            status.addProperty("description", sdk.getDescription());
            status.addProperty("npmPackage", sdk.getNpmPackage());
            status.addProperty("installed", installed);
            // Add the status field for frontend consumption
            status.addProperty("status", installed ? "installed" : "not_installed");
            status.addProperty("runtimeKind", "sdk");

            if (installed) {
                String version = getInstalledVersion(sdk.getId());
                status.addProperty("installedVersion", version);
                status.addProperty("version", version); // Also add the version field

                // Surface whether the installed version meets the SDK's minimum required
                // version (e.g. Claude SDK >= 0.3.182 for the Fable tier). The frontend uses
                // this to warn users before they hit a "model fable" 401 on old CLIs that
                // don't recognize the alias.
                String minRequired = sdk.getMinRequiredVersion();
                if (minRequired != null && version != null && !version.isEmpty()) {
                    status.addProperty("minimumVersion", minRequired);
                    status.addProperty("meetsMinimumVersion", compareVersions(version, minRequired) >= 0);
                }
            }

            result.add(sdk.getId(), status);
        }

        return result;
    }

    /**
     * Checks whether the Node.js environment is available.
     */
    public boolean checkNodeEnvironment() {
        try {
            String cachedPath = this.nodeDetector.getCachedNodePath();
            String cachedVersion = this.nodeDetector.getCachedNodeVersion();
            if (cachedPath != null && cachedVersion != null) {
                return true;
            }

            String nodePath = this.nodeDetector.findNodeExecutable();
            if (nodePath == null) {
                return false;
            }

            // findNodeExecutable() already verifies and caches on successful detection.
            // Only re-verify for the "node" fallback case where detection failed.
            NodeDetectionResult cached = this.nodeDetector.getCachedDetectionResult();
            if (cached != null && cached.isFound()) {
                return true;
            }

            // Fallback case: verify and cache in a single call (avoids double process spawn).
            NodeDetectionResult fallbackResult = this.nodeDetector.verifyAndCacheNodePath(nodePath);
            return fallbackResult.isFound();
        } catch (Exception e) {
            LOG.warn("[DependencyManager] Node.js environment check failed: " + e.getMessage());
            return false;
        }
    }

    // ==================== Private methods ====================

    /**
     * Resolves the npm path based on the node path.
     */
    private String getNpmPath(String nodePath) {
        if (NodeDetector.isWslPath(nodePath)) {
            return resolveWslNpmPath(nodePath);
        }

        boolean windows = PlatformUtils.isWindows();

        // 1. Try to find npm in the same directory as Node.js
        if (nodePath != null && !"node".equals(nodePath)) {
            File nodeFile = new File(nodePath);
            String dir = nodeFile.getParent();
            if (dir != null) {
                File npmFile = findNpmFile(new File(dir), windows);
                if (npmFile != null) {
                    return npmFile.getAbsolutePath();
                }
            }
        }

        // 2. Windows: try to find the full path to npm from the PATH environment variable
        if (windows) {
            String pathEnv = System.getenv("PATH");
            if (pathEnv != null) {
                for (String pathDir : pathEnv.split(File.pathSeparator)) {
                    File npmFile = findNpmFile(new File(pathDir), windows);
                    if (npmFile != null) {
                        LOG.info("[DependencyManager] Found npm in PATH: " + npmFile.getAbsolutePath());
                        return npmFile.getAbsolutePath();
                    }
                }
            }
        }

        // 3. Fall back to the bare command name (usually works on Unix)
        return windows ? "npm.cmd" : "npm";
    }

    /**
     * 在指定目录中查找 npm 可执行文件。
     * <p>Windows 上 npm 可能以 {@code npm.cmd}（标准 Node.js 安装）或
     * {@code npm.exe}（mise、Volta 等版本管理器）形式存在，需按优先级依次查找；
     * 其他平台查找 {@code npm}。
     *
     * @param dir     待查找的目录，为 {@code null} 时返回 {@code null}
     * @param windows 是否在 Windows 平台查找，决定候选文件名集合
     * @return 找到的 npm 文件，未找到返回 {@code null}
     */
    static File findNpmFile(File dir, boolean windows) {
        if (dir == null) {
            return null;
        }
        String[] candidates = windows ? new String[]{"npm.cmd", "npm.exe"} : new String[]{"npm"};
        for (String name : candidates) {
            File candidate = new File(dir, name);
            if (candidate.exists()) {
                return candidate;
            }
        }
        return null;
    }

    /**
     * Resolves the npm path for a WSL node executable.
     * <p>Resolution order (with the first success being cached for the session):
     * <ol>
     *   <li>{@code wsl which npm} — authoritative; works with nvm, Volta, and any
     *       version manager that puts npm on the WSL user's {@code PATH}. A Windows npm
     *       under {@code /mnt/} (WSL appends the Windows {@code PATH}) is ignored: it runs
     *       {@code node.exe}, which cannot use the Linux {@code --prefix}.</li>
     *   <li>Co-located heuristic — assume {@code <nodeDir>/npm} (correct for official
     *       installs and most nvm setups).</li>
     *   <li>Bare {@code "npm"} — last resort; depends on WSL's {@code PATH}.</li>
     * </ol>
     */
    private String resolveWslNpmPath(String nodePath) {
        return resolveWslNpm(nodePath).path();
    }

    private WslNpm resolveWslNpm(String nodePath) {
        WslNpm cached = wslNpmPathCache.get(nodePath);
        if (cached != null) {
            return cached;
        }
        WslNpm result = resolveWslNpm(nodePath, queryWslWhichNpm(), WslPathUtil::wslFileExists);
        wslNpmPathCache.put(nodePath, result);
        return result;
    }

    /**
     * Picks the WSL npm from the {@code wsl which npm} output (null when it found nothing).
     * <p>An npm off the WSL {@code PATH} runs through the configured node with its
     * {@code npm-cli.js}, because its {@code #!/usr/bin/env node} cannot find node there.
     * Version-manager shim folders (Volta, mise, asdf) have no {@code npm-cli.js} beside
     * node, but their npm shim finds node by itself, so it keeps running directly.
     */
    static WslNpm resolveWslNpm(String nodePath, String whichNpm, Predicate<String> wslFileExists) {
        // shortcut: assumes the default /mnt automount root; a custom [automount] root still lets a Windows npm through.
        if (whichNpm != null && whichNpm.startsWith("/") && !whichNpm.startsWith("/mnt/")) {
            LOG.info("[DependencyManager] Resolved WSL npm via `wsl which npm`: " + whichNpm);
            return new WslNpm(whichNpm, true);
        }
        int lastSlash = nodePath.lastIndexOf('/');
        String colocated = (lastSlash > 0) ? nodePath.substring(0, lastSlash) + "/npm" : "npm";
        boolean runDirectly = !wslFileExists.test(npmCliPath(nodePath));
        LOG.info("[DependencyManager] `wsl which npm` did not resolve a Linux npm (" + whichNpm + "); "
                + "falling back to co-located " + colocated
                + (runDirectly ? " (no npm-cli.js beside node, running it directly)" : " via the configured node"));
        return new WslNpm(colocated, runDirectly);
    }

    /**
     * Executes {@code wsl which npm} once and returns the trimmed first stdout line, or null on failure.
     */
    private static String queryWslWhichNpm() {
        try {
            ProcessBuilder pb = new ProcessBuilder("wsl", "which", "npm");
            pb.redirectErrorStream(true);
            Process process = pb.start();
            String line;
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8))) {
                line = reader.readLine();
            }
            if (!process.waitFor(5, TimeUnit.SECONDS)) {
                process.destroyForcibly();
                return null;
            }
            if (process.exitValue() == 0 && line != null && !line.trim().isEmpty()) {
                return line.trim();
            }
        } catch (Exception e) {
            LOG.debug("[DependencyManager] `wsl which npm` failed: " + e.getMessage());
        }
        return null;
    }

    /**
     * Returns the command prefix that runs npm for the given node and npm paths.
     */
    private List<String> npmInvocation(String nodePath, String npmPath) {
        boolean wsl = NodeDetector.isWslPath(nodePath);
        boolean runNpmDirectly = !wsl || resolveWslNpm(nodePath).runDirectly();
        return npmInvocation(wsl, nodePath, npmPath, runNpmDirectly);
    }

    /**
     * Returns the command prefix that runs npm.
     * <p>A native npm runs directly. A WSL npm runs through {@code wsl}. The npm script starts
     * with {@code #!/usr/bin/env node}, and a non-interactive {@code wsl} command only has the
     * default {@code PATH}: Node.js from nvm or unpacked from the nodejs.org tarball is not on
     * it. So unless {@code runNpmDirectly} (see {@link #resolveWslNpm(String, String, Predicate)}),
     * the configured node runs npm's CLI script, {@link #npmCliPath(String)}.
     */
    static List<String> npmInvocation(boolean wsl, String nodePath, String npmPath, boolean runNpmDirectly) {
        List<String> invocation = new ArrayList<>();
        if (!wsl) {
            invocation.add(npmPath);
            return invocation;
        }
        invocation.add("wsl");
        if (runNpmDirectly) {
            invocation.add(npmPath);
            return invocation;
        }
        invocation.add(nodePath);
        invocation.add(npmCliPath(nodePath));
        return invocation;
    }

    /** npm's CLI script in the standard nodejs.org / nvm layout: {@code <nodeDir>/../lib/node_modules/npm/bin/npm-cli.js}. */
    static String npmCliPath(String nodePath) {
        return parentUnixPath(parentUnixPath(nodePath)) + "/lib/node_modules/npm/bin/npm-cli.js";
    }

    private static String parentUnixPath(String path) {
        int lastSlash = path.lastIndexOf('/');
        return lastSlash > 0 ? path.substring(0, lastSlash) : "";
    }

    /**
     * Builds an npm command: the npm invocation followed by {@code args}.
     */
    static List<String> buildNpmCommand(List<String> npmInvocation, String... args) {
        List<String> command = new ArrayList<>(npmInvocation);
        Collections.addAll(command, args);
        return command;
    }

    /**
     * Builds the npm install command for the given npm invocation and {@code --prefix} value.
     */
    static List<String> buildInstallCommand(
            List<String> npmInvocation, String prefix, List<String> packages, int attempt) {
        List<String> install = NpmPermissionHelper.buildInstallCommandWithFallback("npm", prefix, packages, attempt);
        List<String> command = new ArrayList<>(npmInvocation);
        command.addAll(install.subList(1, install.size()));
        return command;
    }

    /**
     * Configures the process environment variables.
     */
    private void configureProcessEnvironment(ProcessBuilder pb) {
        String nodePath = nodeDetector.findNodeExecutable();
        envConfigurator.updateProcessEnvironment(pb, nodePath);
    }

    /**
     * Creates the package.json file.
     */
    private void createPackageJson(Path sdkDir, SdkDefinition sdk) throws IOException {
        JsonObject packageJson = new JsonObject();
        packageJson.addProperty("name", sdk.getId() + "-container");
        packageJson.addProperty("version", "1.0.0");
        packageJson.addProperty("private", true);

        Path packageJsonPath = sdkDir.resolve("package.json");
        try (Writer writer = Files.newBufferedWriter(packageJsonPath, StandardCharsets.UTF_8)) {
            gson.toJson(packageJson, writer);
        }
    }

    /**
     * Updates the manifest.json file.
     */
    private void updateManifest(String sdkId, String version) {
        try {
            Path manifestPath = getDependenciesDir().resolve(MANIFEST_FILE);
            JsonObject manifest;

            if (Files.exists(manifestPath)) {
                try (Reader reader = Files.newBufferedReader(manifestPath, StandardCharsets.UTF_8)) {
                    manifest = JsonParser.parseReader(reader).getAsJsonObject();
                }
            } else {
                manifest = new JsonObject();
            }

            JsonObject sdkInfo = new JsonObject();
            sdkInfo.addProperty("version", version);
            sdkInfo.addProperty("installedAt", System.currentTimeMillis());
            manifest.add(sdkId, sdkInfo);

            try (Writer writer = Files.newBufferedWriter(manifestPath, StandardCharsets.UTF_8)) {
                gson.toJson(manifest, writer);
            }
        } catch (Exception e) {
            LOG.warn("[DependencyManager] Failed to update manifest: " + e.getMessage());
        }
    }

    /**
     * Removes an SDK from manifest.json.
     */
    private void removeFromManifest(String sdkId) {
        try {
            Path manifestPath = getDependenciesDir().resolve(MANIFEST_FILE);
            if (!Files.exists(manifestPath)) {
                return;
            }

            JsonObject manifest;
            try (Reader reader = Files.newBufferedReader(manifestPath, StandardCharsets.UTF_8)) {
                manifest = JsonParser.parseReader(reader).getAsJsonObject();
            }

            manifest.remove(sdkId);

            try (Writer writer = Files.newBufferedWriter(manifestPath, StandardCharsets.UTF_8)) {
                gson.toJson(manifest, writer);
            }
        } catch (Exception e) {
            LOG.warn("[DependencyManager] Failed to remove from manifest: " + e.getMessage());
        }
    }

    /**
     * Recursively deletes a directory.
     *
     * @return a list of paths that failed to delete (empty list means complete success)
     */
    private List<Path> deleteDirectory(Path dir) throws IOException {
        List<Path> failedPaths = new ArrayList<>();

        if (!Files.exists(dir)) {
            return failedPaths;
        }

        // Collect all paths that failed to delete instead of silently ignoring them
        Files.walk(dir)
                .sorted((a, b) -> b.compareTo(a)) // Reverse sort to delete children first
                .forEach(path -> {
                    try {
                        Files.delete(path);
                    } catch (IOException e) {
                        LOG.warn("[DependencyManager] Failed to delete: " + path + " - " + e.getMessage());
                        failedPaths.add(path);
                    }
                });

        if (!failedPaths.isEmpty()) {
            LOG.warn("[DependencyManager] " + failedPaths.size() + " files/directories failed to delete");
        }

        return failedPaths;
    }

    /**
     * Compares two version strings.
     *
     * @return negative if v1 < v2, 0 if equal, positive if v1 > v2
     */
    static int compareVersions(String v1, String v2) {
        if (v1 == null || v2 == null) {
            return 0;
        }

        // Strip the leading 'v' prefix
        v1 = v1.startsWith("v") ? v1.substring(1) : v1;
        v2 = v2.startsWith("v") ? v2.substring(1) : v2;

        String[] parts1 = v1.split("\\.");
        String[] parts2 = v2.split("\\.");

        int maxLen = Math.max(parts1.length, parts2.length);
        for (int i = 0; i < maxLen; i++) {
            int num1 = i < parts1.length ? parseVersionPart(parts1[i]) : 0;
            int num2 = i < parts2.length ? parseVersionPart(parts2[i]) : 0;

            if (num1 != num2) {
                return num1 - num2;
            }
        }

        return 0;
    }

    /**
     * Semver-like pattern: major.minor.patch with optional pre-release suffix.
     * Only allows digits, dots, hyphens, and alphanumeric pre-release tags.
     * Rejects anything that could be used for npm install argument injection.
     */
    private static final java.util.regex.Pattern SEMVER_PATTERN =
            java.util.regex.Pattern.compile("^\\d+\\.\\d+\\.\\d+([-.][a-zA-Z0-9.]+)*$");

    static String normalizeRequestedVersion(String version) {
        if (version == null) {
            return null;
        }

        String trimmed = version.trim();
        if (trimmed.isEmpty()) {
            return null;
        }

        if (trimmed.startsWith("v") || trimmed.startsWith("V")) {
            trimmed = trimmed.substring(1);
        }

        if (!SEMVER_PATTERN.matcher(trimmed).matches()) {
            LOG.warn("[DependencyManager] Rejected invalid version format: " + version);
            return null;
        }

        return trimmed;
    }

    static List<String> buildPackageSpecs(SdkDefinition sdk, String requestedVersion) {
        if (sdk == null) {
            return Collections.emptyList();
        }

        List<String> packages = new ArrayList<>();
        String normalizedRequestedVersion = normalizeRequestedVersion(requestedVersion);
        String targetVersion = normalizedRequestedVersion != null ? normalizedRequestedVersion : sdk.getVersion();
        packages.add(sdk.getNpmPackage() + "@" + targetVersion);
        packages.addAll(sdk.getDependencies());
        return packages;
    }

    static List<String> parseVersionList(String rawJson) {
        List<String> versions = new ArrayList<>();

        try {
            com.google.gson.JsonElement element = JsonParser.parseString(rawJson);
            if (!element.isJsonArray()) {
                return versions;
            }

            // npm >= 9 wraps the version list in an extra array layer
            // (`[["0.0.4", ..., "0.3.221"]]`), while older npm emits a flat array
            // (`["0.0.4", ..., "0.3.221"]`). Unwrap leading array-of-array layers so
            // both shapes reach the same primitive-version leaves; otherwise every
            // element is itself an array, `isJsonPrimitive()` is false, and the whole
            // list is silently dropped (causing the misleading "remote versions
            // unavailable" fallback).
            com.google.gson.JsonArray array = element.getAsJsonArray();
            while (!array.isEmpty()
                    && array.get(0).isJsonArray()
                    && array.size() == 1) {
                array = array.get(0).getAsJsonArray();
            }

            for (com.google.gson.JsonElement item : array) {
                if (!item.isJsonPrimitive()) {
                    continue;
                }

                String version = normalizeRequestedVersion(item.getAsString());
                if (version == null || version.contains("-")) {
                    continue;
                }
                versions.add(version);
            }
        } catch (Exception e) {
            LOG.warn("[DependencyManager] Failed to parse version list: " + e.getMessage());
        }

        versions.sort((left, right) -> compareVersions(right, left));
        return versions;
    }

    /**
     * Parses a single segment of a version string.
     */
    private static int parseVersionPart(String part) {
        // Strip non-numeric suffixes (e.g. -beta, -alpha)
        Pattern pattern = Pattern.compile("^(\\d+)");
        Matcher matcher = pattern.matcher(part);
        if (matcher.find()) {
            return Integer.parseInt(matcher.group(1));
        }
        return 0;
    }
}
