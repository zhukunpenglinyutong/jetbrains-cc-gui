package com.github.claudecodegui.handler.provider;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.google.gson.JsonObject;
import com.intellij.openapi.application.Application;
import com.intellij.openapi.application.ApplicationManager;
import org.junit.Test;

import java.io.IOException;
import java.lang.reflect.Proxy;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;

import static org.junit.Assert.assertEquals;

/**
 * A provider switch in Settings moves the open chat only when that chat follows the global
 * default; a supplier picked for the chat from its own menu stays.
 */
public class ClaudeProviderOperationsRebindTest {

    @Test
    public void failedCliRouteCleanupKeepsTheCurrentProviderAndReportsFailure() {
        Fixture fixture = new Fixture("c");
        List<Runnable> callbacks = new ArrayList<>();
        Application previous = ApplicationManager.getApplication();
        ApplicationManager.setApplication((Application) Proxy.newProxyInstance(Application.class.getClassLoader(),
                new Class<?>[]{Application.class}, (proxy, method, args) -> {
                    if ("invokeLater".equals(method.getName())) callbacks.add((Runnable) args[0]);
                    return method.getReturnType() == boolean.class ? false : null;
                }));
        try {
            fixture.operations.handleSwitchProvider("{\"id\":\"__cli_login__\"}");
            assertEquals(1, fixture.settings.cleanupAttempts);
            assertEquals(0, fixture.settings.configWrites);
            assertEquals("c", fixture.session.getState().getSupplierId("claude"));
            assertEquals(0, fixture.persisted.get());
            assertEquals(1, callbacks.size());
            callbacks.get(0).run();
            assertEquals(List.of("window.showError"), fixture.scripts);
        } finally {
            ApplicationManager.setApplication(previous);
        }
    }

    @Test
    public void chatFollowingThePreviousDefaultMovesToTheNewProvider() {
        Fixture fixture = new Fixture("a");
        fixture.operations.rebindCurrentChatToProvider("b", "a");
        assertEquals("b", fixture.session.getState().getSupplierId("claude"));
        assertEquals(1, fixture.persisted.get());
        assertEquals(List.of(Fixture.REFRESH), fixture.scripts);
    }

    @Test
    public void supplierPickedForTheChatStaysOnSwitchAndOnEditOfTheActiveProvider() {
        Fixture fixture = new Fixture("b");
        fixture.operations.rebindCurrentChatToProvider("c", "a");
        // Editing the active provider re-sends switch_provider with the same id.
        fixture.operations.rebindCurrentChatToProvider("a", "a");
        assertEquals("b", fixture.session.getState().getSupplierId("claude"));
        assertEquals(0, fixture.persisted.get());
        assertEquals(List.of(Fixture.REFRESH, Fixture.REFRESH), fixture.scripts);
    }

    @Test
    public void unusableBindingMovesToTheNewProvider() {
        Fixture fixture = new Fixture("deleted");
        fixture.operations.rebindCurrentChatToProvider("c", "a");
        assertEquals("c", fixture.session.getState().getSupplierId("claude"));
        assertEquals(1, fixture.persisted.get());
    }

    @Test
    public void nonClaudeChatKeepsItsBinding() {
        Fixture fixture = new Fixture("b");
        fixture.session.getState().setProvider("codex");
        fixture.operations.rebindCurrentChatToProvider("c", "b");
        assertEquals("b", fixture.session.getState().getSupplierId("claude"));
        assertEquals(0, fixture.persisted.get());
        assertEquals(List.of(Fixture.REFRESH), fixture.scripts);
    }

    private static final class Fixture {
        private static final String REFRESH = "window.dispatchEvent(new Event('session-suppliers-refresh'));";

        private final ClaudeSession session = new ClaudeSession(null, null, null, Map.of());
        private final AtomicInteger persisted = new AtomicInteger();
        private final List<String> scripts = new ArrayList<>();
        private final ClaudeProviderOperations operations;
        private final FakeSettings settings = new FakeSettings();

        private Fixture(String boundSupplier) {
            HandlerContext context = new HandlerContext(null, null, null, settings, new HandlerContext.JsCallback() {
                @Override
                public void callJavaScript(String functionName, String... args) {
                    scripts.add(functionName);
                }

                @Override
                public String escapeJs(String value) {
                    return value;
                }

                @Override
                public void executeJavaScript(String jsCode) {
                    scripts.add(jsCode);
                }
            });
            context.setSession(session);
            context.setSessionPreferencesChanged(persisted::incrementAndGet);
            session.getState().setSupplierId("claude", boundSupplier);
            operations = new ClaudeProviderOperations(context);
        }
    }

    private static final class FakeSettings extends CodemossSettingsService {
        private final List<JsonObject> providers = List.of(provider("a"), provider("b"), provider("c"));
        private int cleanupAttempts;
        private int configWrites;

        @Override
        public void applyCliLoginToClaudeSettings() throws IOException {
            cleanupAttempts++;
            throw new IOException("settings.json changed concurrently");
        }

        @Override
        public void updateConfig(Consumer<JsonObject> update) {
            configWrites++;
        }

        @Override
        public JsonObject readCliLoginAccountInfo() {
            return null;
        }

        @Override
        public List<JsonObject> getClaudeProviders() {
            return providers;
        }

        @Override
        public JsonObject getActiveClaudeProvider() {
            return providers.get(2);
        }

        private static JsonObject provider(String id) {
            JsonObject provider = new JsonObject();
            provider.addProperty("id", id);
            return provider;
        }
    }
}
