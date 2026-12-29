package com.github.claudecodegui.util;

import com.intellij.openapi.application.Application;
import com.intellij.openapi.application.ApplicationManager;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import java.io.File;
import java.io.IOException;
import java.lang.management.ManagementFactory;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.security.CodeSource;
import java.security.SecureClassLoader;
import java.security.cert.Certificate;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class PlatformDevModeTest {
    private static final String INSTALLED = "/opt/JetBrains/plugins/ccgui";
    private static final String SYSTEM_PATH = "idea.system.path";
    private static final String PLUGINS_PATH = "idea.plugins.path";

    private final Application previousApp = ApplicationManager.getApplication();
    private final String previousSystem = System.getProperty(SYSTEM_PATH);
    private final String previousPlugins = System.getProperty(PLUGINS_PATH);

    @Before
    public void isolateIde() {
        ApplicationManager.setApplication(null);
        System.clearProperty(SYSTEM_PATH);
        System.clearProperty(PLUGINS_PATH);
    }

    @After
    public void restoreIde() {
        restoreProperty(SYSTEM_PATH, previousSystem);
        restoreProperty(PLUGINS_PATH, previousPlugins);
        ApplicationManager.setApplication(previousApp);
    }

    @Test
    public void installedPluginUsesOnlyDebuggerFlagsAndCachesTheFirstDecision() throws Exception {
        Method devMode = pluginAt(INSTALLED);
        boolean debugging = ManagementFactory.getRuntimeMXBean().getInputArguments().stream()
                .anyMatch(arg -> arg.contains("-agentlib:jdwp")
                        || arg.contains("-Xdebug") || arg.contains("-Xrunjdwp"));
        assertEquals(debugging, devMode.invoke(null));

        System.setProperty(SYSTEM_PATH, "/tmp/idea-sandbox/system");
        assertEquals(debugging, devMode.invoke(null));
        assertTrue((boolean) pluginAt(INSTALLED).invoke(null));
    }

    @Test
    public void internalModeIsCheckedOnlyOnce() throws Exception {
        AtomicInteger checks = new AtomicInteger();
        setInternalMode(() -> checks.incrementAndGet() == 1);
        Method devMode = pluginAt(INSTALLED);
        assertTrue((boolean) devMode.invoke(null));
        assertTrue((boolean) devMode.invoke(null));
        assertEquals(1, checks.get());
    }

    @Test
    public void failedInternalModeCheckStopsDetectionBeforeSandboxAndDebugger() throws Exception {
        System.setProperty(SYSTEM_PATH, "/tmp/idea-sandbox/system");
        setInternalMode(() -> { throw new IllegalStateException("IDE unavailable"); });
        assertFalse((boolean) pluginAt("/project/build/plugins/ccgui").invoke(null));
    }

    @Test
    public void detectsBuildInConfiguredPluginsPath() throws Exception {
        setInternalMode(() -> false);
        System.setProperty(PLUGINS_PATH, "C:\\project\\build\\plugins");
        assertTrue((boolean) pluginAt(INSTALLED).invoke(null));
    }

    @Test
    public void detectsBuildInActualPluginDirectory() throws Exception {
        System.setProperty(PLUGINS_PATH, "/opt/JetBrains/plugins");
        assertTrue((boolean) pluginAt("/project/build/distributions/ccgui").invoke(null));
    }

    @Test
    public void recognizesCurrentAndLegacyDebuggerArgumentsBySubstring() {
        assertTrue(PlatformDevMode.hasDebuggerArgument(List.of("-Xmx2g", "-agentlib:jdwp=transport=dt_socket")));
        assertTrue(PlatformDevMode.hasDebuggerArgument(List.of("-Xdebug")));
        assertTrue(PlatformDevMode.hasDebuggerArgument(List.of("-Xrunjdwp:server=y")));
        assertTrue(PlatformDevMode.hasDebuggerArgument(List.of("-Doption=-Xdebug")));
        assertFalse(PlatformDevMode.hasDebuggerArgument(List.of("-agentlib:other", "-XDEBUG", "-Djdwp=true")));
        assertFalse(PlatformDevMode.hasDebuggerArgument(List.of()));
    }

    private static void setInternalMode(BooleanSupplier internal) {
        ApplicationManager.setApplication((Application) Proxy.newProxyInstance(
                Application.class.getClassLoader(), new Class<?>[]{Application.class},
                (proxy, method, args) -> switch (method.getName()) {
                    case "isInternal" -> internal.getAsBoolean();
                    default -> method.getReturnType() == boolean.class ? false : null;
                }));
    }

    private static void restoreProperty(String name, String value) {
        if (value == null) {
            System.clearProperty(name);
        } else {
            System.setProperty(name, value);
        }
    }

    // Give each plugin its own cache and code source, independent of Gradle's build directory.
    private static Method pluginAt(String directory) throws Exception {
        CodeSource source = new CodeSource(new File(directory).toURI().toURL(), (Certificate[]) null);
        ClassLoader loader = new SecureClassLoader(PlatformUtils.class.getClassLoader()) {
            @Override
            protected Class<?> loadClass(String name, boolean resolve) throws ClassNotFoundException {
                if (!name.startsWith(PlatformUtils.class.getPackageName() + ".")) {
                    return super.loadClass(name, resolve);
                }
                Class<?> type = findLoadedClass(name);
                if (type == null) {
                    try (var input = getResourceAsStream(name.replace('.', '/') + ".class")) {
                        if (input == null) {
                            throw new ClassNotFoundException(name);
                        }
                        byte[] bytes = input.readAllBytes();
                        type = defineClass(name, bytes, 0, bytes.length, source);
                    } catch (IOException e) {
                        throw new ClassNotFoundException(name, e);
                    }
                }
                if (resolve) {
                    resolveClass(type);
                }
                return type;
            }
        };
        return loader.loadClass(PlatformUtils.class.getName()).getMethod("isPluginDevMode");
    }
}
