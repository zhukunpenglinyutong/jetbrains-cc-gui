package com.github.claudecodegui.handler.provider;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.google.gson.JsonObject;
import org.junit.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.assertEquals;

/**
 * A provider switch in Settings moves the open chat only when that chat follows the global
 * default; a supplier picked for the chat from its own menu stays.
 */
public class ClaudeProviderOperationsRebindTest {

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

        private Fixture(String boundSupplier) {
            HandlerContext context = new HandlerContext(null, null, null, new FakeSettings(), new HandlerContext.JsCallback() {
                @Override
                public void callJavaScript(String functionName, String... args) {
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
