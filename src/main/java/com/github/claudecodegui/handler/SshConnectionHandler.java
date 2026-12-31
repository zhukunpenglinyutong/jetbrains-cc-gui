package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.BaseMessageHandler;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.claude.ClaudeSDKBridge;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.ssh.RemoteTargetState;
import com.github.claudecodegui.ssh.SshConnectionService;
import com.github.claudecodegui.util.PlatformUtils;
import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.fileChooser.FileChooser;
import com.intellij.openapi.fileChooser.FileChooserDescriptor;
import com.intellij.openapi.vfs.LocalFileSystem;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.util.concurrency.AppExecutorUtil;

import java.nio.file.Path;
import java.util.concurrent.CompletableFuture;

/**
 * SSH connections and the machine a Claude session runs on ("Runs on" picker).
 *
 * <p>Frontend protocol:
 * <ul>
 *   <li>{@code get_ssh_connections} → {@code window.updateRemoteTargets({connections, selectedId, locked})}</li>
 *   <li>{@code set_remote_target:<id>} (empty id = this machine) → {@code window.updateRemoteTargets}</li>
 *   <li>{@code save_ssh_connection:<json>} → {@code window.onSshConnectionSaved({success, connection?, error?})}
 *       and {@code window.updateRemoteTargets}</li>
 *   <li>{@code delete_ssh_connection:<id>} → {@code window.updateRemoteTargets}</li>
 *   <li>{@code test_ssh_connection:<json>} → {@code window.onSshConnectionTestResult({success, version?, error?})}</li>
 *   <li>{@code choose_ssh_key_file} → {@code window.onSshKeyFileChosen(path)}</li>
 * </ul>
 */
public class SshConnectionHandler extends BaseMessageHandler {

    private static final Logger LOG = Logger.getInstance(SshConnectionHandler.class);

    private static final String[] SUPPORTED_TYPES = {
            "get_ssh_connections",
            "set_remote_target",
            "save_ssh_connection",
            "delete_ssh_connection",
            "test_ssh_connection",
            "choose_ssh_key_file",
    };

    private final Gson gson = new Gson();
    private final SshConnectionService service;
    private final Runnable persistTabState;

    /**
     * @param persistTabState saves the tab's session snapshot; called on the EDT after a change
     */
    public SshConnectionHandler(HandlerContext context, Runnable persistTabState) {
        this(context, persistTabState, SshConnectionService.getInstance());
    }

    SshConnectionHandler(HandlerContext context, Runnable persistTabState, SshConnectionService service) {
        super(context);
        this.persistTabState = persistTabState;
        this.service = service;
    }

    @Override
    public String[] getSupportedTypes() {
        return SUPPORTED_TYPES;
    }

    @Override
    public boolean handle(String type, String content) {
        switch (type) {
            case "get_ssh_connections":
                runAsync(this::pushState);
                return true;
            case "set_remote_target":
                runAsync(() -> setRemoteTarget(content));
                return true;
            case "save_ssh_connection":
                runAsync(() -> save(content));
                return true;
            case "delete_ssh_connection":
                runAsync(() -> delete(content));
                return true;
            case "test_ssh_connection":
                runAsync(() -> test(content));
                return true;
            case "choose_ssh_key_file":
                chooseKeyFile();
                return true;
            default:
                return false;
        }
    }

    private static void runAsync(Runnable task) {
        CompletableFuture.runAsync(task, AppExecutorUtil.getAppExecutorService());
    }

    private void pushState() {
        try {
            JsonObject state = RemoteTargetState.build(context.getSession(), service);
            push("window.updateRemoteTargets", state);
        } catch (Exception e) {
            LOG.warn("[SSH] Failed to read SSH connections: " + e.getMessage(), e);
        }
    }

    private void setRemoteTarget(String content) {
        ClaudeSession session = context.getSession();
        if (session == null) {
            return;
        }
        String id = content == null ? "" : content.trim();
        try {
            if (RemoteTargetState.isLocked(session)) {
                LOG.info("[SSH] Ignoring a machine change for a session that already started");
            } else if (id.isEmpty() || service.get(id) != null) {
                session.getState().setRemoteTargetId(id);
                persistOnEdt();
            }
        } catch (Exception e) {
            LOG.warn("[SSH] Failed to select SSH connection: " + e.getMessage(), e);
        }
        pushState();
    }

    private void save(String content) {
        JsonObject reply = new JsonObject();
        try {
            JsonObject saved = service.save(JsonParser.parseString(content).getAsJsonObject());
            reply.addProperty("success", true);
            reply.add("connection", saved);
        } catch (IllegalArgumentException | IllegalStateException e) {
            reply.addProperty("success", false);
            reply.addProperty("error", e.getMessage());
        } catch (Exception e) {
            LOG.warn("[SSH] Failed to save SSH connection: " + e.getMessage(), e);
            reply.addProperty("success", false);
            reply.addProperty("error", "Could not save the SSH connection: " + e.getMessage());
        }
        push("window.onSshConnectionSaved", reply);
        pushState();
    }

    private void delete(String content) {
        String id = content == null ? "" : content.trim();
        try {
            service.delete(id);
            ClaudeSession session = context.getSession();
            if (session != null && id.equals(session.getState().getRemoteTargetId())
                    && !RemoteTargetState.isLocked(session)) {
                session.getState().setRemoteTargetId("");
                persistOnEdt();
            }
        } catch (Exception e) {
            LOG.warn("[SSH] Failed to delete SSH connection: " + e.getMessage(), e);
        }
        pushState();
    }

    private void test(String content) {
        JsonObject target;
        try {
            target = service.buildRemoteTargetFromForm(JsonParser.parseString(content).getAsJsonObject());
        } catch (Exception e) {
            JsonObject reply = new JsonObject();
            reply.addProperty("success", false);
            reply.addProperty("error", e.getMessage());
            push("window.onSshConnectionTestResult", reply);
            return;
        }
        ClaudeSDKBridge bridge = context.getClaudeSDKBridge();
        bridge.testRemoteConnection(target).whenComplete((result, error) -> {
            JsonObject reply = result;
            if (reply == null) {
                reply = new JsonObject();
                reply.addProperty("success", false);
                reply.addProperty("error", error != null ? error.getMessage() : "Unknown error");
            }
            push("window.onSshConnectionTestResult", reply);
        });
    }

    private void chooseKeyFile() {
        ApplicationManager.getApplication().invokeLater(() -> {
            FileChooserDescriptor descriptor = new FileChooserDescriptor(true, false, false, false, false, false)
                    .withTitle("Choose SSH Private Key or PEM File");
            VirtualFile sshDir = LocalFileSystem.getInstance()
                    .refreshAndFindFileByNioFile(Path.of(PlatformUtils.getHomeDirectory(), ".ssh"));
            FileChooser.chooseFile(descriptor, context.getProject(), sshDir, file ->
                    callJavaScript("window.onSshKeyFileChosen", escapeJs(file.getPath())));
        });
    }

    private void persistOnEdt() {
        // Tab indexes belong to Swing.
        ApplicationManager.getApplication().invokeLater(() -> {
            if (!context.isDisposed()) {
                persistTabState.run();
            }
        });
    }

    private void push(String function, JsonObject payload) {
        String json = gson.toJson(payload);
        ApplicationManager.getApplication().invokeLater(() -> {
            if (!context.isDisposed()) {
                callJavaScript(function, escapeJs(json));
            }
        });
    }
}
