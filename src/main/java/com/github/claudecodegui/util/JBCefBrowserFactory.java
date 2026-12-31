package com.github.claudecodegui.util;

import com.intellij.openapi.application.ApplicationInfo;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.util.SystemInfo;
import com.intellij.openapi.util.registry.Registry;
import com.intellij.ui.jcef.JBCefBrowser;
import com.intellij.ui.jcef.JBCefBrowserBase;
import com.intellij.ui.jcef.JBCefBrowserBuilder;
import com.intellij.ui.jcef.JBCefOSRHandlerFactory;
import org.cef.browser.CefBrowser;
import org.cef.handler.CefKeyboardHandler;
import org.cef.handler.CefKeyboardHandlerAdapter;
import org.cef.handler.CefLoadHandler;
import org.cef.misc.BoolRef;

import java.lang.reflect.Method;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.function.Supplier;

/**
 * JBCefBrowser factory.
 * Centrally manages JBCefBrowser creation, configuring the appropriate
 * OSR (Off-Screen Rendering) mode based on the platform and IDEA version.
 *
 * OSR mode behavior:
 * - macOS: OSR disabled (uses native rendering)
 * - Windows: OSR disabled unless a chat tab requests compatibility mode
 * - Linux/Unix: OSR enabled for IDEA 2023+, disabled for earlier versions
 */
public final class JBCefBrowserFactory {

    private static final Logger LOG = Logger.getInstance(JBCefBrowserFactory.class);
    private static final int CONTROL_CHAR_MAX = 0x1F;
    private static final String JCEF_ENABLED_REGISTRY_KEY = "ide.browser.jcef.enabled";
    /**
     * Toggles JCEF's out-of-process (remote CEF server) mode. On by default from
     * IntelliJ 2025.2 / JCEF 144, where it triggers JBR-9234: an NPE in
     * RemoteMessageRouterImpl when a JBCefJSQuery message router is created.
     */
    private static final String JCEF_OUT_OF_PROCESS_REGISTRY_KEY = "ide.browser.jcef.out-of-process.enabled";
    private static final ConcurrentMap<Class<?>, Optional<Method>> IS_CLOSED_METHODS = new ConcurrentHashMap<>();
    /**
     * Package of Gateway/JetBrains Client backend proxies for browsers that paint on the client,
     * currently {@code com.jetbrains.rdserver.cef.BackendCefBrowser}.
     */
    private static final String REMOTE_DEVELOPMENT_PACKAGE = "com.jetbrains.rdserver.";
    private static final Set<String> LOGGED_BROWSER_CLASSES = ConcurrentHashMap.newKeySet();

    /**
     * First platform baseline version (2026.1) whose JBCefApp initialization
     * calls JCefAppConfig.isRemoteEnabled(). Older platforms work fine with
     * JBRs that lack this API, so the mismatch check must not apply to them.
     */
    private static final int REMOTE_API_REQUIRED_SINCE_BASELINE = 261;

    /** First JBR build line that ships JCefAppConfig.isRemoteEnabled(). */
    public static final String REQUIRED_JBR_BUILD = "b1373";

    /** Describes why JCEF can or cannot be used in the current IDE. */
    public enum JcefSupportStatus {
        SUPPORTED,
        DISABLED_BY_REGISTRY,
        OUTDATED_JBR,
        ANDROID_STUDIO_PLUGIN_MISSING,
        UNAVAILABLE
    }

    private JBCefBrowserFactory() {
        // Utility class, do not instantiate
    }

    /** Gateway's backend proxy has no local paint callbacks; out-of-process JCEF still does. */
    public static boolean isRemoteDevelopmentBrowser(CefBrowser browser) {
        if (browser == null) {
            return false;
        }
        String className = browser.getClass().getName();
        boolean remote = isRemoteDevelopmentBrowserClass(className);
        // One line per implementation shows which surface path a moved platform class takes.
        if (LOGGED_BROWSER_CLASSES.add(className)) {
            LOG.info("JCEF browser implementation " + className + ", client-side surface repaint=" + remote);
        }
        return remote;
    }

    /**
     * Registers load callbacks without losing the platform's in-process handler.
     *
     * <p>Classic CefClient accepts only its first load handler, already occupied by JBCefClient.
     * Remote clients replace the previous raw handler, which takes over JBCefClient's dispatch for
     * this browser's own client. Their browser-keyed platform dispatch can lose callbacks, so they
     * retain the direct registration workaround.</p>
     */
    public static void addLoadHandler(JBCefBrowser browser, CefLoadHandler handler) {
        CefBrowser cefBrowser = browser.getCefBrowser();
        registerLoadHandler(
                cefBrowser.getClass().getName(),
                () -> browser.getJBCefClient().addLoadHandler(handler, cefBrowser),
                () -> browser.getJBCefClient().getCefClient().addLoadHandler(handler));
    }

    static void registerLoadHandler(String browserClassName, Runnable platformRegistration, Runnable nativeRegistration) {
        if (browserClassName != null && (browserClassName.startsWith("com.jetbrains.cef.remote.")
                || isRemoteDevelopmentBrowserClass(browserClassName))) {
            nativeRegistration.run();
        } else {
            platformRegistration.run();
        }
    }

    /** The class name is internal; matching the package tolerates a renamed proxy class. */
    static boolean isRemoteDevelopmentBrowserClass(String className) {
        return className != null && className.startsWith(REMOTE_DEVELOPMENT_PACKAGE);
    }

    /**
     * Create a JBCefBrowser instance.
     * Automatically selects the appropriate OSR setting based on the current platform and IDEA version.
     *
     * @return a JBCefBrowser instance
     */
    public static JBCefBrowser create() {
        return create((JBCefOSRHandlerFactory) null);
    }

    /**
     * Create a browser with an optional OSR handler factory.
     *
     * <p>The factory is always attached to the builder when supplied. Remote JCEF may override a
     * platform's requested windowed mode and create an OSR browser, so the pre-build mode is not
     * authoritative. A genuinely windowed browser simply does not use the OSR factory.</p>
     *
     * @param osrHandlerFactory custom OSR factory, or {@code null} for the platform default.
     * @return a configured JBCefBrowser instance.
     */
    public static JBCefBrowser create(JBCefOSRHandlerFactory osrHandlerFactory) {
        return createBrowser(osrHandlerFactory, determineOsrMode(), false);
    }

    /** Only this chat browser may opt into OSR. Other tabs and permission dialogs keep their defaults. */
    public static JBCefBrowser createChatBrowser(JBCefOSRHandlerFactory osrHandlerFactory, boolean requestWindowsOsr) {
        boolean platformDefault = determineOsrMode();
        boolean osr = chatOsrMode(platformDefault, SystemInfo.isWindows, requestWindowsOsr);
        return createBrowser(osrHandlerFactory, osr, osr && !platformDefault);
    }

    static boolean chatOsrMode(boolean platformDefault, boolean windows, boolean requestWindowsOsr) {
        return platformDefault || (windows && requestWindowsOsr);
    }

    /** Notify a local OSR chat browser using the same logical-size lookup as the IDE. */
    public static void notifyChatOsrResize(JBCefBrowser browser) {
        CefBrowser cefBrowser = browser.getCefBrowser();
        if (!isBrowserClosed(cefBrowser)) {
            OsrFrameRateLimiter.onChatResize(browser.getComponent());
            cefBrowser.wasResized(0, 0);
        }
    }

    private static JBCefBrowser createBrowser(JBCefOSRHandlerFactory osrHandlerFactory, boolean isOffScreenRendering,
                                              boolean allowWindowedRetry) {
        boolean isDevMode = PlatformUtils.isPluginDevMode();
        LOG.info("Creating JBCefBrowser with OSR=" + isOffScreenRendering
                + " (platform=" + getPlatformName() + ", ideaVersion=" + getIdeaMajorVersion()
                + ", devMode=" + isDevMode + ")");

        try {
            // Also cover plugin installation after the application startup callback has passed.
            JcefJawtPreloader.preloadIfNeeded();
            // .setCreateImmediately(true) causes new tabs to stall on "Checking SDK status".
            JBCefBrowser browser = createWithFallback(
                    () -> configureBuilder(JBCefBrowser.createBuilder(), isOffScreenRendering,
                            isDevMode, osrHandlerFactory).build(),
                    value -> {
                        configureKeyboardWorkaround(value);
                        configureContextMenu(value, isDevMode);
                        OsrFrameRateLimiter.install(value);
                    },
                    failure -> {
                        if (allowWindowedRetry) {
                            LOG.warn("OSR unavailable for this chat; retrying with windowed rendering", failure);
                            return configureBuilder(JBCefBrowser.createBuilder(), false, isDevMode, osrHandlerFactory).build();
                        }
                        LOG.warn("JBCefBrowser builder failed; creating a default browser after cleanup", failure);
                        return new JBCefBrowser();
                    },
                    JBCefBrowser::dispose,
                    allowWindowedRetry || osrHandlerFactory == null);
            LOG.info("JBCefBrowser created successfully, browserId=" + System.identityHashCode(browser)
                    + ", osrFactoryInstalled=" + (osrHandlerFactory != null));
            return browser;
        } catch (Exception | LinkageError e) {
            throw newJcefUnavailableException(e);
        }
    }

    /**
     * Applies browser-builder options while preserving a custom OSR factory even when the
     * requested rendering mode is windowed. Remote JCEF can force OSR only during build.
     */
    static JBCefBrowserBuilder configureBuilder(
            JBCefBrowserBuilder builder,
            boolean offScreenRendering,
            boolean devMode,
            JBCefOSRHandlerFactory osrHandlerFactory
    ) {
        applyBuilderOptions(
                offScreenRendering,
                devMode,
                osrHandlerFactory,
                builder::setOffScreenRendering,
                builder::setEnableOpenDevToolsMenuItem,
                builder::setOSRHandlerFactory);
        return builder;
    }

    /** Applies builder options through injectable setters so wiring is testable without JCEF. */
    static void applyBuilderOptions(
            boolean offScreenRendering,
            boolean devMode,
            JBCefOSRHandlerFactory osrHandlerFactory,
            Consumer<Boolean> osrModeSetter,
            Consumer<Boolean> devToolsSetter,
            Consumer<JBCefOSRHandlerFactory> osrFactorySetter
    ) {
        osrModeSetter.accept(offScreenRendering);
        devToolsSetter.accept(devMode);
        if (osrHandlerFactory != null) {
            osrFactorySetter.accept(osrHandlerFactory);
        }
    }

    /** A fallback is permitted only after the failed instance released its native resources. */
    static <T> T createWithFallback(Supplier<T> primary, Consumer<T> configure, Function<Throwable, T> fallback,
                                    Consumer<T> dispose, boolean fallbackAllowed) {
        T browser = null;
        try {
            browser = primary.get();
            configure.accept(browser);
            return browser;
        } catch (RuntimeException | LinkageError failure) {
            if (browser != null) {
                try {
                    dispose.accept(browser);
                } catch (RuntimeException | LinkageError disposalFailure) {
                    failure.addSuppressed(disposalFailure);
                    throw failure;
                }
            }
            if (!fallbackAllowed) {
                throw failure;
            }
            try {
                return initializeBrowser(() -> fallback.apply(failure), configure, dispose);
            } catch (RuntimeException | LinkageError fallbackFailure) {
                fallbackFailure.addSuppressed(failure);
                throw fallbackFailure;
            }
        }
    }

    /**
     * Create a JBCefBrowser instance and load the specified URL.
     *
     * @param url the URL to load
     * @return a JBCefBrowser instance
     */
    public static JBCefBrowser create(String url) {
        return initializeBrowser(JBCefBrowserFactory::create, browser -> {
            if (url != null && !url.isEmpty()) {
                browser.loadURL(url);
            }
        }, JBCefBrowser::dispose);
    }

    /** Retain ownership until initialization succeeds; a load failure must not leak a browser. */
    static <T> T initializeBrowser(Supplier<T> factory, Consumer<T> initialize, Consumer<T> dispose) {
        T browser = factory.get();
        try {
            initialize.accept(browser);
            return browser;
        } catch (RuntimeException | LinkageError failure) {
            try {
                dispose.accept(browser);
            } catch (RuntimeException | LinkageError disposalFailure) {
                failure.addSuppressed(disposalFailure);
            }
            throw failure;
        }
    }

    /**
     * Wrap a fatal browser-creation failure into an IllegalStateException whose
     * message mentions JCEF. A LinkageError here usually means the IDE's JBR and
     * platform disagree on the JCEF API (e.g. Android Studio 2026.x bundling a
     * JBR without JCefAppConfig.isRemoteEnabled()). Callers already route
     * IllegalStateException with "JCEF" in the message to their
     * "JCEF not supported" UI, so this turns an uncatchable EDT crash into a
     * graceful error panel.
     */
    private static IllegalStateException newJcefUnavailableException(Throwable cause) {
        LOG.error("JCEF browser creation failed completely", cause);
        return new IllegalStateException("JCEF browser creation failed: " + cause, cause);
    }

    /**
     * Determine whether to enable OSR mode based on platform and IDEA version.
     *
     * @return true to enable OSR, false to disable
     */
    private static boolean determineOsrMode() {
        if (SystemInfo.isMac) {
            // macOS: disable OSR
            return false;
        } else if (SystemInfo.isLinux || SystemInfo.isUnix) {
            // Linux/Unix: depends on IDEA version
            int version = getIdeaMajorVersion();
            // Enable OSR for IDEA 2023+
            return version >= 2023;
        } else if (SystemInfo.isWindows) {
            // Windows: disable OSR
            return false;
        }
        // Unknown platform, disable OSR by default
        return false;
    }

    /**
     * Get the IDEA major version number.
     *
     * @return the IDEA major version (e.g., 2023, 2024), or 0 if parsing fails
     */
    private static int getIdeaMajorVersion() {
        try {
            ApplicationInfo appInfo = ApplicationInfo.getInstance();
            var majorVersion = appInfo.getMajorVersion();
            return Integer.parseInt(majorVersion);
        } catch (Exception e) {
            LOG.warn("Failed to get IDEA version: " + e.getMessage());
        }
        return 0;
    }

    /**
     * Get the current platform name (for logging purposes).
     *
     * @return the platform name
     */
    private static String getPlatformName() {
        if (SystemInfo.isMac) {
            return "macOS";
        } else if (SystemInfo.isLinux) {
            return "Linux";
        } else if (SystemInfo.isUnix) {
            return "Unix";
        } else if (SystemInfo.isWindows) {
            return "Windows";
        }
        return "Unknown";
    }

    /**
     * Checks whether a CEF browser is known to be closed.
     *
     * <p>The {@code CefBrowser.isClosed()} API is not available on every JCEF
     * version supported by this plugin's 233+ platform range. Reflection keeps
     * the guard optional: an older runtime without the method is treated as
     * active, while invocation failures on runtimes that expose it are treated
     * as closed.</p>
     *
     * @param browser the CEF browser to inspect.
     * @return true when the browser is null, reports closed, or cannot be queried safely.
     */
    public static boolean isBrowserClosed(CefBrowser browser) {
        if (browser == null) {
            return true;
        }
        Optional<Method> method = IS_CLOSED_METHODS.computeIfAbsent(
                browser.getClass(), JBCefBrowserFactory::findIsClosedMethod);
        if (method.isEmpty()) {
            return false;
        }
        try {
            return Boolean.TRUE.equals(method.get().invoke(browser));
        } catch (ReflectiveOperationException | RuntimeException | LinkageError e) {
            LOG.debug("Failed to query JCEF browser closed state: " + e.getMessage(), e);
            return true;
        }
    }

    static Optional<Method> findIsClosedMethod(Class<?> browserClass) {
        try {
            // CefBrowserWr inherits this public method from the package-private CefBrowser_N.
            // Reflecting on the implementation makes invoke() fail even on a live window.
            Class<?> api = CefBrowser.class.isAssignableFrom(browserClass) ? CefBrowser.class : browserClass;
            return Optional.of(api.getMethod("isClosed"));
        } catch (NoSuchMethodException | SecurityException | LinkageError e) {
            return Optional.empty();
        }
    }

    /**
     * Check whether JCEF is available.
     *
     * @return true if JCEF is supported
     */
    public static boolean isJcefSupported() {
        return getJcefSupportStatus() == JcefSupportStatus.SUPPORTED;
    }

    /**
     * Resolve JCEF availability without calling {@code JBCefApp.isSupported()}
     * while the IDE registry explicitly disables JCEF. The platform caches the
     * first support result, so calling it too early would keep returning false
     * even after the user enables JCEF for the current process.
     *
     * @return the current JCEF support status
     */
    public static JcefSupportStatus getJcefSupportStatus() {
        try {
            return determineJcefSupport(
                    Registry.is(JCEF_ENABLED_REGISTRY_KEY, true),
                    com.intellij.ui.jcef.JBCefApp::isSupported,
                    JBCefBrowserFactory::isJbrMissingJcefRemoteApi,
                    JBCefBrowserFactory::isAndroidStudioJcefPluginMissing
            );
        } catch (Exception | LinkageError e) {
            LOG.warn("Failed to check JCEF support: " + e.getMessage());
            return JcefSupportStatus.UNAVAILABLE;
        }
    }

    static JcefSupportStatus determineJcefSupport(
            boolean registryEnabled,
            BooleanSupplier platformSupported,
            BooleanSupplier remoteApiMissing,
            BooleanSupplier androidStudioPluginMissing
    ) {
        if (!registryEnabled) {
            return JcefSupportStatus.DISABLED_BY_REGISTRY;
        }
        if (!platformSupported.getAsBoolean()) {
            if (androidStudioPluginMissing.getAsBoolean()) {
                return JcefSupportStatus.ANDROID_STUDIO_PLUGIN_MISSING;
            }
            return JcefSupportStatus.UNAVAILABLE;
        }
        if (remoteApiMissing.getAsBoolean()) {
            LOG.warn("JCEF disabled: this platform requires JCefAppConfig.isRemoteEnabled() but the current"
                    + " JBR does not provide it. Upgrade the Boot Java Runtime to a JBR with JCEF "
                    + REQUIRED_JBR_BUILD + " or newer.");
            return JcefSupportStatus.OUTDATED_JBR;
        }
        return JcefSupportStatus.SUPPORTED;
    }

    /**
     * Enable the IDE registry flag used by {@code JBCefApp.isSupported()}.
     * A restart is still required because the platform caches support checks.
     *
     * @return true when the registry value was updated successfully
     */
    public static boolean enableJcefInRegistry() {
        try {
            Registry.get(JCEF_ENABLED_REGISTRY_KEY).setValue(true);
            return Registry.is(JCEF_ENABLED_REGISTRY_KEY, true);
        } catch (Exception | LinkageError e) {
            LOG.warn("Failed to enable JCEF in IDE registry: " + e.getMessage(), e);
            return false;
        }
    }

    /**
     * Disable the IDE registry flag that runs JCEF in out-of-process (remote CEF
     * server) mode. That mode throws {@code NullPointerException} in
     * {@code RemoteMessageRouterImpl} on the JCEF builds bundled with IntelliJ
     * 2025.2+ (JCEF 144) whenever a {@code JBCefJSQuery} message router is
     * created — <a href="https://youtrack.jetbrains.com/issue/JBR-9234">JBR-9234</a>.
     * Flipping it off is the documented workaround; the flag is read during
     * JBCefApp initialization, so an IDE restart is required for it to take effect.
     *
     * @return true when the registry value was updated successfully
     */
    public static boolean disableOutOfProcessJcefInRegistry() {
        try {
            Registry.get(JCEF_OUT_OF_PROCESS_REGISTRY_KEY).setValue(false);
            // The key defaults to true, so a successful write must read back false.
            return !Registry.is(JCEF_OUT_OF_PROCESS_REGISTRY_KEY, true);
        } catch (Exception | LinkageError e) {
            LOG.warn("Failed to disable out-of-process JCEF in IDE registry: " + e.getMessage(), e);
            return false;
        }
    }

    private static boolean isAndroidStudioJcefPluginMissing() {
        return JcefMissingGuidance.isAndroidStudioWithSeparateJcefModule()
                && ApplicationManager.getApplication().getService(JcefModuleAvailability.class) == null;
    }

    /**
     * Detect the known platform/JBR mismatch where the IDE platform (2026.1+)
     * calls {@code JCefAppConfig.isRemoteEnabled()} during JBCefApp
     * initialization but the bundled JBR predates that API (older than
     * {@link #REQUIRED_JBR_BUILD}), e.g. Android Studio Quail 2026.1.1.
     * Initializing JCEF in that state throws NoSuchMethodError.
     *
     * @return true if the current JBR is missing the JCEF remote API required by this platform
     */
    public static boolean isJbrMissingJcefRemoteApi() {
        try {
            int baseline = ApplicationInfo.getInstance().getBuild().getBaselineVersion();
            if (!isRemoteApiRequiredByPlatform(baseline)) {
                return false;
            }
            Class<?> config = Class.forName("com.jetbrains.cef.JCefAppConfig");
            return !hasJcefRemoteApi(config);
        } catch (Exception | LinkageError e) {
            // Cannot determine; do not block normal initialization.
            LOG.warn("Failed to detect JBR JCEF remote API availability: " + e.getMessage());
            return false;
        }
    }

    /**
     * Whether the given platform baseline version requires the JCEF remote API
     * ({@code JCefAppConfig.isRemoteEnabled()}) during JBCefApp initialization.
     */
    static boolean isRemoteApiRequiredByPlatform(int baselineVersion) {
        return baselineVersion >= REMOTE_API_REQUIRED_SINCE_BASELINE;
    }

    /**
     * Whether the given JCefAppConfig class exposes {@code isRemoteEnabled()}.
     */
    static boolean hasJcefRemoteApi(Class<?> jcefAppConfigClass) {
        try {
            jcefAppConfigClass.getMethod("isRemoteEnabled");
            return true;
        } catch (NoSuchMethodException e) {
            return false;
        }
    }

    /**
     * Configure the browser context menu.
     * Enables the context menu in development mode and disables it in production.
     *
     * @param browser the JBCefBrowser instance
     */
    private static void configureContextMenu(JBCefBrowser browser, boolean isDevMode) {
        browser.setProperty(JBCefBrowserBase.Properties.NO_CONTEXT_MENU, !isDevMode);
        LOG.info("Context menu " + (isDevMode ? "enabled" : "disabled") + " (devMode=" + isDevMode + ")");
    }

    /**
     * Workaround for Windows JCEF issue where IME composition and certain key combinations
     * generate control character events on non-editable fields, causing unwanted input in the chat area.
     */
    private static void configureKeyboardWorkaround(JBCefBrowser browser) {
        if (!SystemInfo.isWindows) {
            return;
        }
        // Register via getCefClient().addKeyboardHandler rather than the
        // JBCefClient.addKeyboardHandler convenience overload — the JCEF docs
        // warn against the convenience methods. The browser's implicit client
        // serves only this browser, so this matches the original pre-build
        // behaviour without leaking a separately-created JBCefClient.
        browser.getJBCefClient().getCefClient().addKeyboardHandler(createKeyboardWorkaroundHandler());
    }

    private static CefKeyboardHandler createKeyboardWorkaroundHandler() {
        return new CefKeyboardHandlerAdapter() {
            @Override
            public boolean onPreKeyEvent(CefBrowser cefBrowser, CefKeyboardHandler.CefKeyEvent event, BoolRef isKeyboardShortcut) {
                if (shouldSuppressProblematicCharEvent(event)) {
                    LOG.debug("[JCEF] Suppressed problematic key event before platform conversion: " + event);
                    return true;
                }
                return false;
            }
        };
    }

    static boolean shouldSuppressProblematicCharEvent(CefKeyboardHandler.CefKeyEvent event) {
        if (event == null) {
            return false;
        }
        if (event.type != CefKeyboardHandler.CefKeyEvent.EventType.KEYEVENT_CHAR) {
            return false;
        }
        if (event.focus_on_editable_field) {
            return false;
        }
        if (event.windows_key_code == 0) {
            return false;
        }
        return event.character == 0 || event.character <= CONTROL_CHAR_MAX;
    }
}
