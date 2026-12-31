package com.github.claudecodegui.ssh;

import com.github.claudecodegui.settings.CodemossSettingsService;
import com.github.claudecodegui.util.PlatformUtils;
import com.google.gson.JsonObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import java.lang.reflect.Field;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

public class SshConnectionServiceTest {

    private static final class MemorySecretStore implements SshSecretStore {
        final Map<String, String> passwords = new HashMap<>();

        @Override
        public String getPassword(String connectionId) {
            return passwords.get(connectionId);
        }

        @Override
        public void setPassword(String connectionId, String password) {
            if (password == null || password.isEmpty()) {
                passwords.remove(connectionId);
            } else {
                passwords.put(connectionId, password);
            }
        }
    }

    private String originalHome;
    private Path home;
    private MemorySecretStore secrets;
    private SshConnectionService service;

    @Before
    public void setUp() throws Exception {
        home = Files.createTempDirectory("ssh-connections-home");
        Field field = PlatformUtils.class.getDeclaredField("cachedRealHomeDir");
        field.setAccessible(true);
        originalHome = (String) field.get(null);
        field.set(null, home.toString());
        Files.createDirectories(home.resolve(".codemoss"));
        secrets = new MemorySecretStore();
        service = new SshConnectionService(new CodemossSettingsService(), secrets);
    }

    @After
    public void restoreHome() throws Exception {
        Field field = PlatformUtils.class.getDeclaredField("cachedRealHomeDir");
        field.setAccessible(true);
        field.set(null, originalHome);
    }

    private static JsonObject form(String authMethod) {
        JsonObject input = new JsonObject();
        input.addProperty("name", "Dev box");
        input.addProperty("host", "10.42.236.178");
        input.addProperty("port", "22");
        input.addProperty("user", "ubuntu");
        input.addProperty("remoteDir", "~/work/mui");
        input.addProperty("authMethod", authMethod);
        return input;
    }

    private String configText() throws Exception {
        return Files.readString(home.resolve(".codemoss").resolve("config.json"), StandardCharsets.UTF_8);
    }

    @Test
    public void savesDefaultKeyConnectionWithDefaults() throws Exception {
        JsonObject saved = service.save(form(SshConnectionService.AUTH_DEFAULT_KEY));

        assertNotNull(saved.get("id"));
        assertEquals("claude", saved.get("claudeCommand").getAsString());
        assertEquals(22, saved.get("port").getAsInt());
        assertFalse(saved.has("keyPath"));
        List<JsonObject> all = service.list();
        assertEquals(1, all.size());
        assertEquals("Dev box", all.get(0).get("name").getAsString());
    }

    @Test
    public void passwordGoesToTheSecretStoreAndNeverToConfig() throws Exception {
        JsonObject input = form(SshConnectionService.AUTH_PASSWORD);
        input.addProperty("password", "s3cret-pw");

        JsonObject saved = service.save(input);
        String id = saved.get("id").getAsString();

        assertFalse(configText().contains("s3cret-pw"));
        assertEquals("s3cret-pw", secrets.getPassword(id));
        assertTrue(service.get(id).get("hasPassword").getAsBoolean());
        assertFalse(service.get(id).has("password"));
        assertEquals("s3cret-pw", service.buildRemoteTarget(id).get("password").getAsString());
    }

    @Test
    public void emptyPasswordOnUpdateKeepsTheStoredOne() throws Exception {
        JsonObject input = form(SshConnectionService.AUTH_PASSWORD);
        input.addProperty("password", "first");
        String id = service.save(input).get("id").getAsString();

        JsonObject update = form(SshConnectionService.AUTH_PASSWORD);
        update.addProperty("id", id);
        update.addProperty("remoteDir", "/srv/other");
        service.save(update);

        assertEquals("first", secrets.getPassword(id));
        assertEquals("/srv/other", service.get(id).get("remoteDir").getAsString());
        assertEquals(1, service.list().size());
    }

    @Test
    public void newPasswordConnectionRequiresAPassword() {
        IllegalArgumentException error = assertThrows(IllegalArgumentException.class,
                () -> service.save(form(SshConnectionService.AUTH_PASSWORD)));
        assertTrue(error.getMessage().contains("password"));
    }

    @Test
    public void switchingAwayFromPasswordRemovesIt() throws Exception {
        JsonObject input = form(SshConnectionService.AUTH_PASSWORD);
        input.addProperty("password", "pw");
        String id = service.save(input).get("id").getAsString();

        JsonObject update = form(SshConnectionService.AUTH_PEM);
        update.addProperty("id", id);
        update.addProperty("keyPath", "~/keys/aws.pem");
        service.save(update);

        assertNull(secrets.getPassword(id));
        assertEquals("~/keys/aws.pem", service.get(id).get("keyPath").getAsString());
        assertFalse(service.buildRemoteTarget(id).has("password"));
    }

    @Test
    public void deleteRemovesConnectionAndPassword() throws Exception {
        JsonObject input = form(SshConnectionService.AUTH_PASSWORD);
        input.addProperty("password", "pw");
        String id = service.save(input).get("id").getAsString();

        service.delete(id);

        assertTrue(service.list().isEmpty());
        assertNull(secrets.getPassword(id));
        assertThrows(IllegalStateException.class, () -> service.buildRemoteTarget(id));
    }

    @Test
    public void formTargetUsesTypedPasswordOrFallsBackToStoredOne() throws Exception {
        JsonObject input = form(SshConnectionService.AUTH_PASSWORD);
        input.addProperty("password", "stored");
        String id = service.save(input).get("id").getAsString();

        JsonObject typed = form(SshConnectionService.AUTH_PASSWORD);
        typed.addProperty("password", "typed");
        assertEquals("typed", service.buildRemoteTargetFromForm(typed).get("password").getAsString());

        JsonObject blank = form(SshConnectionService.AUTH_PASSWORD);
        blank.addProperty("id", id);
        assertEquals("stored", service.buildRemoteTargetFromForm(blank).get("password").getAsString());
    }

    @Test
    public void updatingAMissingConnectionFails() {
        JsonObject input = form(SshConnectionService.AUTH_DEFAULT_KEY);
        input.addProperty("id", "gone");
        assertThrows(IllegalArgumentException.class, () -> service.save(input));
    }

    @Test
    public void validateRejectsUnsafeOrMissingFields() {
        JsonObject optionHost = form(SshConnectionService.AUTH_DEFAULT_KEY);
        optionHost.addProperty("host", "-oProxyCommand=touch /tmp/x");
        assertNotNull(SshConnectionService.validate(optionHost));

        JsonObject badPort = form(SshConnectionService.AUTH_DEFAULT_KEY);
        badPort.addProperty("port", "99999");
        assertNotNull(SshConnectionService.validate(badPort));

        JsonObject multiLineDir = form(SshConnectionService.AUTH_DEFAULT_KEY);
        multiLineDir.addProperty("remoteDir", "/srv\nrm -rf ~");
        assertNotNull(SshConnectionService.validate(multiLineDir));

        assertNotNull(SshConnectionService.validate(form(SshConnectionService.AUTH_KEY_FILE)));
        assertNotNull(SshConnectionService.validate(form("kerberos")));
        assertNull(SshConnectionService.validate(form(SshConnectionService.AUTH_DEFAULT_KEY)));
    }
}
