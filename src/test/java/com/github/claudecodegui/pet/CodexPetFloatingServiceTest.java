package com.github.claudecodegui.pet;

import com.google.gson.JsonObject;
import com.intellij.util.xmlb.XmlSerializer;
import org.jdom.Element;
import org.junit.Test;

import javax.swing.JComponent;
import javax.swing.JPanel;
import javax.swing.SwingUtilities;
import javax.swing.Timer;
import java.awt.Image;
import java.awt.Rectangle;
import java.awt.image.BufferedImage;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class CodexPetFloatingServiceTest {

    @Test
    public void onlyVisibleSpritesAnimateAndShowingResumesWithoutReloading() throws Exception {
        onEdt(() -> {
            try (PetView pet = new PetView()) {
                pet.install(false);
                assertFalse(pet.animation.isRunning());
                pet.install(true);
                assertTrue(pet.animation.isRunning());
                pet.parent.setVisible(false);
                assertFalse(pet.animation.isRunning());
                pet.parent.setVisible(true);
                assertTrue(pet.animation.isRunning());
                pet.install(null);
                assertFalse("The built-in fallback is static", pet.animation.isRunning());
            }
            return null;
        });
    }

    @Test
    public void visibleSpriteAdvancesWhileActivityUpdatesKeepArriving() throws Exception {
        PetView pet = onEdt(PetView::new);
        CountDownLatch ticks = new CountDownLatch(3);
        Timer reports = new Timer(25, event -> {
            pet.service.updateActivity("tab", "running");
            pet.schedule();
        });
        try {
            onEdt(() -> {
                pet.service.updateActivity("tab", "running");
                pet.install(true);
                pet.animation.addActionListener(event -> ticks.countDown());
                reports.start();
                return null;
            });
            assertTrue("Repeated updates postponed the animation", ticks.await(3, TimeUnit.SECONDS));
            assertTrue(onEdt(() -> pet.field("animationFrame").getInt(pet.service)) >= 3);
        } finally {
            onEdt(() -> {
                reports.stop();
                pet.close();
                return null;
            });
        }
    }

    @Test
    public void identicalHeartbeatsExtendSourceLifetimeWithoutRedrawing() throws Exception {
        onEdt(() -> {
            try (PetView pet = new PetView()) {
                var service = pet.service;
                long now = System.currentTimeMillis();
                assertTrue(service.recordActivity("tab", "running", true, now));
                assertFalse(service.recordActivity("tab", "running", true, now + 30_000));
                assertFalse(service.expirePetState(now + 40_000));
                assertEquals(visualState("RUNNING"), pet.field("visualState").get(service));
                assertTrue(service.expirePetState(now + 70_000));
                assertEquals(visualState("IDLE"), pet.field("visualState").get(service));
            }
            return null;
        });
    }

    @Test
    public void identicalStateStillHandlesTabSwitchAndAttachmentRetry() throws Exception {
        onEdt(() -> {
            try (PetView pet = new PetView()) {
                var service = pet.service;
                long now = System.currentTimeMillis();
                service.recordActivity("a", "idle", true, now);
                service.recordActivity("b", "idle", false, now);
                service.showBubble(bubblePayload("a"));
                assertTrue(service.recordActivity("b", "idle", true, now));
                assertNull(activeBubble(service));
                pet.parent.removeAll();
                assertTrue(service.recordActivity("b", "idle", true, now));
            }
            return null;
        });
    }

    @Test
    public void hiddenStaticPetExpiresBubblesAndPrunesSourcesWithoutAnimating() throws Exception {
        onEdt(() -> {
            try (PetView pet = new PetView()) {
                pet.install(false);
                pet.parent.setVisible(false);
                long now = System.currentTimeMillis();
                pet.service.recordActivity("tab", "running", true, now);
                pet.service.showBubble(bubblePayload("tab"));
                pet.schedule();
                Timer maintenance = (Timer) pet.field("maintenanceTimer").get(pet.service);
                assertTrue(maintenance.isRunning());
                assertFalse(pet.animation.isRunning());
                assertTrue(pet.service.expirePetState(now + 6_000));
                assertNull(activeBubble(pet.service));
                pet.schedule();
                assertTrue(maintenance.isRunning());
                assertTrue(pet.service.expirePetState(now + 40_000));
                pet.schedule();
                assertFalse(maintenance.isRunning());
                assertFalse(pet.animation.isRunning());
                assertEquals(0, pet.field("animationFrame").getInt(pet.service));
            }
            return null;
        });
    }

    private static <T> T onEdt(Callable<T> action) throws Exception {
        FutureTask<T> task = new FutureTask<>(action);
        SwingUtilities.invokeAndWait(task);
        return task.get();
    }

    private static final class PetView implements AutoCloseable {
        private final CodexPetFloatingService service = createService();
        private final JPanel parent = new JPanel();
        private final Timer animation;
        private final Method schedule;

        private PetView() throws Exception {
            animation = (Timer) field("animationTimer").get(service);
            schedule = CodexPetFloatingService.class.getDeclaredMethod("schedulePetUpdate");
            schedule.setAccessible(true);
            Field component = field("petComponent");
            var constructor = component.getType().getDeclaredConstructor(CodexPetFloatingService.class);
            constructor.setAccessible(true);
            JComponent view = (JComponent) constructor.newInstance(service);
            component.set(service, view);
            parent.add(view);
            parent.addNotify();
            assertTrue(view.isShowing());
        }

        private Field field(String name) throws Exception {
            Field field = CodexPetFloatingService.class.getDeclaredField(name);
            field.setAccessible(true);
            return field;
        }

        private void install(Boolean sprite) throws Exception {
            Class<?> type = field("loadedPet").getType();
            var constructor = type.getDeclaredConstructor(Image.class, int.class, int.class, boolean.class);
            constructor.setAccessible(true);
            var image = new BufferedImage(8, 9, BufferedImage.TYPE_INT_ARGB);
            Object pet = sprite == null ? null : constructor.newInstance(image, 8, 9, sprite);
            Method install = CodexPetFloatingService.class.getDeclaredMethod("installLoadedPet", type);
            install.setAccessible(true);
            install.invoke(service, pet);
        }

        private void schedule() {
            try {
                schedule.invoke(service);
            } catch (ReflectiveOperationException error) {
                throw new AssertionError(error);
            }
        }

        @Override
        public void close() {
            parent.removeNotify();
            service.dispose();
        }
    }

    @Test
    public void rejectsUnsafeSelectedPetIds() {
        assertEquals("builtin", CodexPetFloatingService.sanitizePetId("../outside.webp"));
        assertEquals("builtin", CodexPetFloatingService.sanitizePetId("C:/outside.webp"));
        assertEquals("builtin", CodexPetFloatingService.sanitizePetId("/outside.webp"));
        assertEquals("safe/spritesheet.webp",
                CodexPetFloatingService.sanitizePetId("safe\\spritesheet.webp"));
    }

    @Test
    public void storesAndRestoresNormalizedFrameCoordinates() {
        double stored = CodexPetFloatingService.storeCoordinate(450, 900);

        assertEquals(0.5d, stored, 0.00001d);
        assertEquals(600, CodexPetFloatingService.restoreCoordinate(stored, 1200));
        assertEquals(0, CodexPetFloatingService.restoreCoordinate(-1.0d, 1200));
        assertEquals(1200, CodexPetFloatingService.restoreCoordinate(2.0d, 1200));
        assertEquals(0.0d, CodexPetFloatingService.storeCoordinate(50, 0), 0.00001d);
    }

    @Test
    public void snapshotsPositionFromProjectStateIndependentlyOfGlobalSettings() {
        CodexPetFloatingService.PetState projectState = new CodexPetFloatingService.PetState();
        projectState.positionX = 0.25d;
        projectState.positionY = 0.75d;
        JsonObject snapshot = new JsonObject();

        CodexPetFloatingService.addProjectPosition(snapshot, projectState);

        assertEquals(0.25d, snapshot.get("positionX").getAsDouble(), 0.00001d);
        assertEquals(0.75d, snapshot.get("positionY").getAsDouble(), 0.00001d);
    }

    @Test
    public void normalizesCatalogDisplayOptions() {
        assertEquals(12, CodexPetFloatingService.normalizeCatalogPageSize(1));
        assertEquals(24, CodexPetFloatingService.normalizeCatalogPageSize(13));
        assertEquals(36, CodexPetFloatingService.normalizeCatalogPageSize(25));
        assertEquals(48, CodexPetFloatingService.normalizeCatalogPageSize(60));
        assertEquals("name_desc", CodexPetFloatingService.normalizeCatalogSort("name_desc"));
        assertEquals("default", CodexPetFloatingService.normalizeCatalogSort("unknown"));
    }

    @Test
    public void normalizesConfiguredSizeWithFrontendBounds() {
        CodexPetFloatingService.PetState small = new CodexPetFloatingService.PetState();
        small.size = 1;
        CodexPetFloatingService.PetState large = new CodexPetFloatingService.PetState();
        large.size = 900;

        assertEquals(32, CodexPetFloatingService.sanitizeState(small).size);
        assertEquals(512, CodexPetFloatingService.sanitizeState(large).size);
    }

    @Test
    public void sanitizesBubbleConfiguration() {
        CodexPetFloatingService.PetState state = new CodexPetFloatingService.PetState();
        state.bubbleDurationSeconds = 99;
        state.bubbleSize = "huge";
        state.bubbleTemplates.put("task_success", List.of("", "done\u0000now"));

        CodexPetFloatingService.PetState sanitized = CodexPetFloatingService.sanitizeState(state);

        assertEquals(20, sanitized.bubbleDurationSeconds);
        assertEquals("medium", sanitized.bubbleSize);
        assertEquals("done now", sanitized.bubbleTemplates.get("task_success").get(0));
    }

    @Test
    public void rendersTaskDurationInBubbleTemplates() throws Exception {
        JsonObject payload = new JsonObject();
        payload.addProperty("durationMs", 12_800);

        assertEquals("Completed in 12.8s", renderBubbleTemplate("Completed in {duration}", payload));
    }

    @Test
    public void keepsBubbleCloseButtonInsideBubbleBounds() throws Exception {
        Rectangle bubble = new Rectangle(12, 24, 260, 82);
        Rectangle close = bubbleCloseBounds(bubble);

        assertTrue(bubble.contains(close));
        assertTrue(close.width >= 16);
        assertTrue(close.height >= 16);
    }

    @Test
    public void activeSourceHeartbeatDoesNotDismissBackgroundBubble() throws Exception {
        CodexPetFloatingService service = createService();
        service.updateActivity("active", "running", true);
        service.showBubble(bubblePayload("background"));

        service.updateActivity("active", "running", true);

        assertEquals("background", activeBubbleSourceId(service));
    }

    @Test
    public void disposingSourceDismissesItsBubble() throws Exception {
        CodexPetFloatingService service = createService();
        service.showBubble(bubblePayload("disposed-source"));
        assertNotNull(activeBubble(service));

        service.updateActivity("disposed-source", "disposed", false);

        assertNull(activeBubble(service));
    }

    @Test
    public void switchingActiveSourceDismissesPreviousSourceBubble() throws Exception {
        CodexPetFloatingService service = createService();
        service.updateActivity("first", "running", true);
        service.showBubble(bubblePayload("first"));

        service.updateActivity("second", "running", true);

        assertNull(activeBubble(service));
    }

    @Test
    public void disposingAnotherSourceKeepsCurrentBubble() throws Exception {
        CodexPetFloatingService service = createService();
        service.showBubble(bubblePayload("current"));

        service.updateActivity("other", "disposed", false);

        assertEquals("current", activeBubbleSourceId(service));
    }

    @Test
    public void sanitizesPetdexNetworkConfigurationWithFrontendBounds() {
        CodexPetFloatingService.PetState state = new CodexPetFloatingService.PetState();
        state.petdexConnectTimeoutSeconds = 500;
        state.petdexRequestTimeoutSeconds = 500;
        state.petdexRetryAttempts = 99;

        CodexPetFloatingService.PetState sanitized = CodexPetFloatingService.sanitizeState(state);

        assertEquals(300, sanitized.petdexConnectTimeoutSeconds);
        assertEquals(300, sanitized.petdexRequestTimeoutSeconds);
        assertEquals(10, sanitized.petdexRetryAttempts);
    }

    @Test
    public void normalizesPetConfigurationScope() {
        CodexPetFloatingService.PetState state = new CodexPetFloatingService.PetState();
        state.scope = "global";
        assertEquals("global", CodexPetFloatingService.sanitizeState(state).scope);
        state.scope = "unknown";
        assertEquals("project", CodexPetFloatingService.sanitizeState(state).scope);
        assertEquals("project", CodexPetFloatingService.normalizeScope(null));
    }

    @Test
    public void preservesDefaultAnimationMappingsForExistingPetConfigurations() {
        CodexPetFloatingService.PetState state = CodexPetFloatingService.sanitizeState(
                new CodexPetFloatingService.PetState());

        assertEquals(List.of("idle"), state.actionMappings.get("idle"));
        assertEquals(List.of("jumping"), state.actionMappings.get("success"));
        assertEquals(List.of("review"), state.actionMappings.get("thinking"));
        assertEquals(List.of("running"), state.actionMappings.get("running"));
        assertEquals(List.of("failed"), state.actionMappings.get("error"));
    }

    @Test
    public void fallsBackOnlyInvalidAnimationMappings() {
        Map<String, List<String>> configured = new HashMap<>();
        configured.put("idle", List.of("waving", "waving", "unknown", "review"));
        configured.put("success", List.of("unknown"));
        configured.put("thinking", List.of("waiting"));
        configured.put("running", null);
        configured.put("error", List.of("running-left"));

        Map<String, List<String>> sanitized = CodexPetFloatingService.sanitizeActionMappings(configured);

        assertEquals(List.of("waving", "review"), sanitized.get("idle"));
        assertEquals(List.of("jumping"), sanitized.get("success"));
        assertEquals(List.of("waiting"), sanitized.get("thinking"));
        assertEquals(List.of("running"), sanitized.get("running"));
        assertEquals(List.of("running-left"), sanitized.get("error"));
    }

    @Test
    public void migratesLegacyAnimationStringsAndPersistsArrays() throws Exception {
        CodexPetFloatingService service = createService();
        JsonObject mappings = new JsonObject();
        mappings.addProperty("idle", "waving");
        mappings.add("success", new com.google.gson.JsonArray());
        JsonObject config = new JsonObject();
        config.add("actionMappings", mappings);

        service.applyConfig(config);

        Method method = CodexPetFloatingService.class.getDeclaredMethod(
                "actionMappingsToJson", Map.class);
        method.setAccessible(true);
        JsonObject persisted = (JsonObject) method.invoke(
                null, service.getState().actionMappings);
        assertTrue(persisted.get("idle").isJsonArray());
        assertEquals("waving", persisted.getAsJsonArray("idle").get(0).getAsString());
        assertEquals("jumping", persisted.getAsJsonArray("success").get(0).getAsString());
    }

    @Test
    public void migratesLegacyProjectStateAnimationStrings() {
        LegacyPetState legacy = new LegacyPetState();
        legacy.actionMappings.put("idle", "waving");
        Element serialized = XmlSerializer.serialize(legacy);

        CodexPetFloatingService.PetState loaded = XmlSerializer.deserialize(
                serialized, CodexPetFloatingService.PetState.class);
        CodexPetFloatingService.PetState sanitized = CodexPetFloatingService.sanitizeState(loaded);

        assertEquals(List.of("waving"), sanitized.actionMappings.get("idle"));
    }

    @Test
    public void persistsMultiActionProjectStateMappings() {
        CodexPetFloatingService.PetState state = new CodexPetFloatingService.PetState();
        state.actionMappings.put("idle", List.of("waving", "review"));

        Element serialized = XmlSerializer.serialize(state);
        CodexPetFloatingService.PetState loaded = XmlSerializer.deserialize(
                serialized, CodexPetFloatingService.PetState.class);
        CodexPetFloatingService.PetState sanitized = CodexPetFloatingService.sanitizeState(loaded);

        assertEquals(List.of("waving", "review"), sanitized.actionMappings.get("idle"));
    }

    @Test
    public void selectsAndCachesOneConfiguredAnimationActionPerState() throws Exception {
        CodexPetFloatingService service = createService();
        CodexPetFloatingService.PetState state = new CodexPetFloatingService.PetState();
        state.actionMappings.put("idle", List.of("waving", "review"));
        service.loadState(state);

        Object visualState = visualState("IDLE");
        Method method = CodexPetFloatingService.class.getDeclaredMethod(
                "animationActionFor", visualState.getClass());
        method.setAccessible(true);
        String first = ((Enum<?>) method.invoke(service, visualState)).name();
        String second = ((Enum<?>) method.invoke(service, visualState)).name();

        assertTrue(List.of("WAVING", "REVIEW").contains(first));
        assertEquals(first, second);
    }

    @Test
    public void activeSourceStateOverridesBackgroundError() throws Exception {
        Map<String, Object> states = new HashMap<>();
        Map<String, Boolean> activeSources = new HashMap<>();
        states.put("background", visualState("ERROR"));
        states.put("active", visualState("RUNNING"));
        activeSources.put("background", false);
        activeSources.put("active", true);

        assertEquals("RUNNING", aggregateVisualStateName(states, activeSources));
    }

    @Test
    public void backgroundStateDoesNotRepresentAnUntrackedActiveTab() throws Exception {
        Map<String, Object> states = new HashMap<>();
        Map<String, Boolean> activeSources = new HashMap<>();
        states.put("background", visualState("RUNNING"));
        activeSources.put("background", false);

        assertEquals("IDLE", aggregateVisualStateName(states, activeSources));
    }

    private static Object visualState(String name) throws Exception {
        Class<?> visualStateClass = Class.forName(
                "com.github.claudecodegui.pet.CodexPetFloatingService$VisualState");
        return Enum.valueOf((Class<Enum>) visualStateClass.asSubclass(Enum.class), name);
    }

    private static String renderBubbleTemplate(String template, JsonObject payload) throws Exception {
        Method method = CodexPetFloatingService.class.getDeclaredMethod(
                "renderBubbleTemplate", String.class, JsonObject.class);
        method.setAccessible(true);
        return (String) method.invoke(null, template, payload);
    }

    private static Rectangle bubbleCloseBounds(Rectangle bubble) throws Exception {
        Method method = CodexPetFloatingService.class.getDeclaredMethod(
                "bubbleCloseBounds", Rectangle.class);
        method.setAccessible(true);
        return (Rectangle) method.invoke(null, bubble);
    }

    private static CodexPetFloatingService createService() {
        com.intellij.openapi.project.Project project = (com.intellij.openapi.project.Project) Proxy.newProxyInstance(
                CodexPetFloatingServiceTest.class.getClassLoader(),
                new Class<?>[]{com.intellij.openapi.project.Project.class},
                (proxy, method, args) -> {
                    if ("isDisposed".equals(method.getName())) {
                        return true;
                    }
                    if ("hashCode".equals(method.getName())) {
                        return System.identityHashCode(proxy);
                    }
                    if ("equals".equals(method.getName())) {
                        return proxy == args[0];
                    }
                    Class<?> returnType = method.getReturnType();
                    if (returnType == boolean.class) {
                        return false;
                    }
                    if (returnType == int.class) {
                        return 0;
                    }
                    if (returnType == long.class) {
                        return 0L;
                    }
                    return null;
                });
        CodexPetFloatingService service = new CodexPetFloatingService(project);
        JsonObject enablePet = new JsonObject();
        enablePet.addProperty("enabled", true);
        service.applyConfig(enablePet);
        return service;
    }

    private static JsonObject bubblePayload(String sourceId) {
        JsonObject payload = new JsonObject();
        payload.addProperty("event", "running");
        payload.addProperty("sourceId", sourceId);
        return payload;
    }

    private static Object activeBubble(CodexPetFloatingService service) throws Exception {
        Field field = CodexPetFloatingService.class.getDeclaredField("activeBubble");
        field.setAccessible(true);
        return field.get(service);
    }

    private static String activeBubbleSourceId(CodexPetFloatingService service) throws Exception {
        Object bubble = activeBubble(service);
        assertNotNull(bubble);
        Field field = bubble.getClass().getDeclaredField("sourceId");
        field.setAccessible(true);
        return (String) field.get(bubble);
    }

    private static String aggregateVisualStateName(Map<String, Object> states,
                                                   Map<String, Boolean> activeSources) throws Exception {
        Method method = CodexPetFloatingService.class.getDeclaredMethod(
                "aggregateVisualState", Map.class, Map.class);
        method.setAccessible(true);
        return ((Enum<?>) method.invoke(null, states, activeSources)).name();
    }

    public static final class LegacyPetState {
        public Map<String, String> actionMappings = new HashMap<>();
    }
}
