package com.github.claudecodegui.ssh;

import com.github.claudecodegui.settings.CodemossSettingsService;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Pattern;

/**
 * Saved SSH connections that a Claude session can run on.
 *
 * <p>Connections live in the {@code sshConnections} array of {@code ~/.codemoss/config.json}
 * without any secret. A password goes to the {@link SshSecretStore}; the config only
 * records the auth method. Key and PEM files are referenced by path and never read here.
 */
public class SshConnectionService {

    static final String SECTION_KEY = "sshConnections";

    public static final String AUTH_DEFAULT_KEY = "defaultKey";
    public static final String AUTH_KEY_FILE = "keyFile";
    public static final String AUTH_PASSWORD = "password";
    public static final String AUTH_PEM = "pem";
    private static final Set<String> AUTH_METHODS = Set.of(AUTH_DEFAULT_KEY, AUTH_KEY_FILE, AUTH_PASSWORD, AUTH_PEM);

    // Kept in step with ai-bridge/utils/ssh-remote.js, which validates again before ssh runs.
    private static final Pattern HOST_PATTERN = Pattern.compile("^[A-Za-z0-9_][A-Za-z0-9_.:%-]*$");
    private static final Pattern USER_PATTERN = Pattern.compile("^[A-Za-z0-9_][A-Za-z0-9_.-]*$");
    private static final Pattern CONTROL_CHARS = Pattern.compile("[\\x00-\\x1f]");
    private static final int MAX_FIELD_LENGTH = 1024;

    private static volatile SshConnectionService instance;

    private final CodemossSettingsService settingsService;
    private final SshSecretStore secretStore;

    /** The service backed by config.json and the IDE's PasswordSafe. */
    public static SshConnectionService getInstance() {
        SshConnectionService current = instance;
        if (current == null) {
            synchronized (SshConnectionService.class) {
                current = instance;
                if (current == null) {
                    current = new SshConnectionService(new CodemossSettingsService(), new PasswordSafeSshSecretStore());
                    instance = current;
                }
            }
        }
        return current;
    }

    public SshConnectionService(CodemossSettingsService settingsService, SshSecretStore secretStore) {
        this.settingsService = settingsService;
        this.secretStore = secretStore;
    }

    /** All saved connections, each with {@code hasPassword}, never with the password. */
    public List<JsonObject> list() throws IOException {
        List<JsonObject> result = new ArrayList<>();
        for (JsonElement element : readSection(settingsService.readConfig())) {
            if (element.isJsonObject()) {
                result.add(forDisplay(element.getAsJsonObject()));
            }
        }
        return result;
    }

    /** The saved connection, without the password, or null. */
    public JsonObject get(String id) throws IOException {
        JsonObject stored = findStored(id);
        return stored == null ? null : forDisplay(stored);
    }

    /**
     * Create or update a connection from the dialog's form.
     *
     * @param input fields of the form; {@code password} is optional on update, where an
     *              empty value keeps the stored one
     * @return the saved connection, as {@link #list()} shows it
     * @throws IllegalArgumentException with a message for the user when a field is invalid
     */
    public JsonObject save(JsonObject input) throws IOException {
        String error = validate(input);
        if (error != null) {
            throw new IllegalArgumentException(error);
        }
        String requestedId = string(input, "id");
        String id = requestedId.isEmpty() ? UUID.randomUUID().toString() : requestedId;
        if (!requestedId.isEmpty() && findStored(requestedId) == null) {
            throw new IllegalArgumentException("This SSH connection no longer exists.");
        }
        JsonObject connection = normalized(input, id);
        String authMethod = string(connection, "authMethod");
        String password = input.has("password") && !input.get("password").isJsonNull()
                ? input.get("password").getAsString() : "";

        if (AUTH_PASSWORD.equals(authMethod)) {
            if (password.isEmpty() && isBlank(secretStore.getPassword(id))) {
                throw new IllegalArgumentException("Enter the SSH password.");
            }
            if (!password.isEmpty()) {
                secretStore.setPassword(id, password);
            }
        } else {
            secretStore.removePassword(id);
        }

        settingsService.updateConfig(config -> {
            JsonArray section = readSection(config);
            JsonArray updated = new JsonArray();
            boolean replaced = false;
            for (JsonElement element : section) {
                if (element.isJsonObject() && id.equals(string(element.getAsJsonObject(), "id"))) {
                    updated.add(connection);
                    replaced = true;
                } else {
                    updated.add(element);
                }
            }
            if (!replaced) {
                updated.add(connection);
            }
            config.add(SECTION_KEY, updated);
        });
        return forDisplay(connection);
    }

    public void delete(String id) throws IOException {
        if (isBlank(id)) {
            return;
        }
        settingsService.updateConfig(config -> {
            JsonArray updated = new JsonArray();
            for (JsonElement element : readSection(config)) {
                if (!(element.isJsonObject() && id.equals(string(element.getAsJsonObject(), "id")))) {
                    updated.add(element);
                }
            }
            config.add(SECTION_KEY, updated);
        });
        secretStore.removePassword(id);
    }

    /**
     * The {@code remoteTarget} request parameter for the bridge, password included.
     *
     * @throws IllegalStateException when the connection was deleted or its password is gone
     */
    public JsonObject buildRemoteTarget(String id) throws IOException {
        JsonObject stored = findStored(id);
        if (stored == null) {
            throw new IllegalStateException("The SSH connection of this session was deleted. Start a new session to pick another one.");
        }
        return withPassword(stored.deepCopy(), null);
    }

    /**
     * Target for "Test connection" from the dialog's unsaved form. An empty password
     * falls back to the one stored for the same connection.
     */
    public JsonObject buildRemoteTargetFromForm(JsonObject input) {
        String error = validate(input);
        if (error != null) {
            throw new IllegalArgumentException(error);
        }
        String id = string(input, "id");
        JsonObject target = normalized(input, id.isEmpty() ? "unsaved" : id);
        String typed = input.has("password") && !input.get("password").isJsonNull()
                ? input.get("password").getAsString() : "";
        return withPassword(target, typed.isEmpty() ? null : typed);
    }

    private JsonObject withPassword(JsonObject target, String typedPassword) {
        if (AUTH_PASSWORD.equals(string(target, "authMethod"))) {
            String password = typedPassword != null ? typedPassword : secretStore.getPassword(string(target, "id"));
            if (isBlank(password)) {
                throw new IllegalStateException("The password of SSH connection \"" + string(target, "name")
                        + "\" is not available. Edit the connection and enter it again.");
            }
            target.addProperty("password", password);
        }
        return target;
    }

    /** Null when the form is valid, otherwise a message for the user. */
    public static String validate(JsonObject input) {
        if (input == null) {
            return "Missing SSH connection.";
        }
        String host = string(input, "host");
        if (host.isEmpty() || !HOST_PATTERN.matcher(host).matches() || host.length() > 255) {
            return "Enter a valid host name or IP address.";
        }
        String user = string(input, "user");
        if (user.isEmpty() || !USER_PATTERN.matcher(user).matches() || user.length() > 128) {
            return "Enter a valid user name.";
        }
        int port = port(input);
        if (port < 1 || port > 65535) {
            return "The port must be between 1 and 65535.";
        }
        String remoteDir = string(input, "remoteDir");
        if (remoteDir.isEmpty() || hasControlChars(remoteDir) || remoteDir.length() > MAX_FIELD_LENGTH) {
            return "Enter the remote working folder.";
        }
        String claudeCommand = string(input, "claudeCommand");
        if (hasControlChars(claudeCommand) || claudeCommand.length() > MAX_FIELD_LENGTH) {
            return "Enter a valid remote Claude command.";
        }
        String authMethod = authMethod(input);
        if (!AUTH_METHODS.contains(authMethod)) {
            return "Choose how to sign in.";
        }
        if (AUTH_KEY_FILE.equals(authMethod) || AUTH_PEM.equals(authMethod)) {
            String keyPath = string(input, "keyPath");
            if (keyPath.isEmpty() || hasControlChars(keyPath) || keyPath.length() > MAX_FIELD_LENGTH) {
                return AUTH_PEM.equals(authMethod) ? "Enter the path of the PEM file." : "Enter the path of the private key file.";
            }
        }
        if (AUTH_PASSWORD.equals(authMethod) && input.has("password") && !input.get("password").isJsonNull()
                && input.get("password").getAsString().matches("(?s).*[\\r\\n].*")) {
            return "The password cannot contain line breaks.";
        }
        String name = string(input, "name");
        if (hasControlChars(name) || name.length() > 128) {
            return "The name is too long.";
        }
        return null;
    }

    /** The fields persisted in config.json, in a fixed shape. */
    private static JsonObject normalized(JsonObject input, String id) {
        String user = string(input, "user");
        String host = string(input, "host");
        String name = string(input, "name");
        String authMethod = authMethod(input);
        String claudeCommand = string(input, "claudeCommand");

        JsonObject connection = new JsonObject();
        connection.addProperty("id", id);
        connection.addProperty("name", name.isEmpty() ? user + "@" + host : name);
        connection.addProperty("host", host);
        connection.addProperty("port", port(input));
        connection.addProperty("user", user);
        connection.addProperty("remoteDir", string(input, "remoteDir"));
        connection.addProperty("claudeCommand", claudeCommand.isEmpty() ? "claude" : claudeCommand);
        connection.addProperty("authMethod", authMethod);
        if (AUTH_KEY_FILE.equals(authMethod) || AUTH_PEM.equals(authMethod)) {
            connection.addProperty("keyPath", string(input, "keyPath"));
        }
        return connection;
    }

    private JsonObject forDisplay(JsonObject stored) {
        JsonObject copy = stored.deepCopy();
        copy.remove("password");
        if (AUTH_PASSWORD.equals(string(copy, "authMethod"))) {
            copy.addProperty("hasPassword", !isBlank(secretStore.getPassword(string(copy, "id"))));
        }
        return copy;
    }

    private JsonObject findStored(String id) throws IOException {
        if (isBlank(id)) {
            return null;
        }
        for (JsonElement element : readSection(settingsService.readConfig())) {
            if (element.isJsonObject() && id.equals(string(element.getAsJsonObject(), "id"))) {
                return element.getAsJsonObject();
            }
        }
        return null;
    }

    private static JsonArray readSection(JsonObject config) {
        if (config != null && config.has(SECTION_KEY) && config.get(SECTION_KEY).isJsonArray()) {
            return config.getAsJsonArray(SECTION_KEY);
        }
        return new JsonArray();
    }

    private static String authMethod(JsonObject input) {
        String value = string(input, "authMethod");
        return value.isEmpty() ? AUTH_DEFAULT_KEY : value;
    }

    private static int port(JsonObject input) {
        if (!input.has("port") || input.get("port").isJsonNull()) {
            return 22;
        }
        try {
            String raw = input.get("port").getAsString().trim();
            return raw.isEmpty() ? 22 : Integer.parseInt(raw);
        } catch (RuntimeException e) {
            return -1;
        }
    }

    static String string(JsonObject object, String key) {
        if (object == null || !object.has(key) || object.get(key).isJsonNull() || !object.get(key).isJsonPrimitive()) {
            return "";
        }
        return object.get(key).getAsString().trim();
    }

    private static boolean hasControlChars(String value) {
        return CONTROL_CHARS.matcher(value).find();
    }

    private static boolean isBlank(String value) {
        return value == null || value.isEmpty();
    }
}
