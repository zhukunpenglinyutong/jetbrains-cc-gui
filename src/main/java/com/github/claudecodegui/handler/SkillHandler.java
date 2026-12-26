package com.github.claudecodegui.handler;

import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.handler.core.BaseMessageHandler;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.skill.CodexSkillService;
import com.github.claudecodegui.skill.SkillService;
import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.application.ReadAction;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.fileChooser.FileChooser;
import com.intellij.openapi.fileChooser.FileChooserDescriptor;
import com.intellij.openapi.fileEditor.FileEditorManager;
import com.intellij.openapi.vfs.LocalFileSystem;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.util.concurrency.AppExecutorUtil;

import java.io.File;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;

/**
 * Skill management message handler.
 */
public class SkillHandler extends BaseMessageHandler {

    private static final Logger LOG = Logger.getInstance(SkillHandler.class);
    private static final Gson GSON = new Gson();

    private static final String[] SUPPORTED_TYPES = {
        "get_all_skills",
        "import_skill",
        "delete_skill",
        "open_skill",
        "toggle_skill"
    };

    public SkillHandler(HandlerContext context) {
        super(context);
    }

    private String workspaceRoot(boolean isCodex) {
        ClaudeSession session = context.getSession();
        return resolveWorkspaceRoot(isCodex, session == null ? null : session.getCwd(), context.getProject().getBasePath());
    }

    static String resolveWorkspaceRoot(boolean isCodex, String sessionCwd, String projectBase) {
        return isCodex && sessionCwd != null && !sessionCwd.isBlank() ? sessionCwd : projectBase;
    }

    @Override
    public String[] getSupportedTypes() {
        return SUPPORTED_TYPES;
    }

    @Override
    public boolean handle(String type, String content) {
        switch (type) {
            case "get_all_skills":
                handleGetAllSkills(content);
                return true;
            case "import_skill":
                handleImportSkill(content);
                return true;
            case "delete_skill":
                handleDeleteSkill(content);
                return true;
            case "open_skill":
                handleOpenSkill(content);
                return true;
            case "toggle_skill":
                handleToggleSkill(content);
                return true;
            default:
                return false;
        }
    }

    /**
     * Get all skills (dispatches to Claude or Codex service based on provider).
     */
    private void handleGetAllSkills(String content) {
        JsonObject response = new JsonObject();
        boolean isCodex = "codex".equalsIgnoreCase(context.getCurrentProvider());
        try {
            if (content != null && !content.isBlank()) {
                JsonObject request = GSON.fromJson(content, JsonObject.class);
                if (request != null && request.has("requestId")) {
                    response.add("requestId", request.get("requestId"));
                }
            }
            String workspaceRoot = workspaceRoot(isCodex);

            JsonObject skills;
            if (isCodex) {
                skills = CodexSkillService.getAllSkills(workspaceRoot);
            } else {
                skills = SkillService.getAllSkills(workspaceRoot);
            }

            JsonObject data = skills.deepCopy();
            data.addProperty("ok", true);
            if (response.has("requestId")) {
                data.add("requestId", response.get("requestId"));
            }
            String skillsJson = GSON.toJson(data);

            ApplicationManager.getApplication().invokeLater(() -> {
                callJavaScript("window.updateSkills", escapeJs(skillsJson));
            });
        } catch (Exception e) {
            LOG.error("[SkillHandler] Failed to get all skills: " + e.getMessage(), e);
            response.addProperty("ok", false);
            String fallbackJson = response.toString();
            ApplicationManager.getApplication().invokeLater(() -> {
                callJavaScript("window.updateSkills", escapeJs(fallbackJson));
            });
        }
    }

    /**
     * Import a skill (show file chooser dialog).
     * Dispatches to CodexSkillService or SkillService based on provider.
     */
    private void handleImportSkill(String content) {
        try {
            JsonObject json = GSON.fromJson(content, JsonObject.class);
            String scope = json.has("scope") ? json.get("scope").getAsString() : "global";
            boolean isCodex = "codex".equalsIgnoreCase(context.getCurrentProvider());

            // Capture the target before the chooser or background work can outlive a session switch.
            String workspaceRoot = workspaceRoot(isCodex);
            ApplicationManager.getApplication().invokeLater(() -> {
                FileChooserDescriptor descriptor;
                if (isCodex) {
                    // Codex skills must be directories containing SKILL.md
                    descriptor = new FileChooserDescriptor(
                        false, // chooseFiles
                        true,  // chooseFolders
                        false, // chooseJars
                        false, // chooseJarsAsFiles
                        false, // chooseJarContents
                        true   // chooseMultiple
                    );
                    descriptor.setTitle("选择 Codex Skill 文件夹");
                } else {
                    descriptor = new FileChooserDescriptor(
                        true,  // chooseFiles
                        true,  // chooseFolders
                        false, // chooseJars
                        false, // chooseJarsAsFiles
                        false, // chooseJarContents
                        true   // chooseMultiple
                    );
                    descriptor.setTitle("选择 Skill 文件或文件夹");
                }

                // Start in the same workspace that will receive the imported skill.
                VirtualFile initialDir = null;
                String projectPath = workspaceRoot;
                if (projectPath != null) {
                    initialDir = LocalFileSystem.getInstance().findFileByPath(NodeDetector.toVfsPath(projectPath));
                }

                VirtualFile[] selectedFiles = FileChooser.chooseFiles(descriptor, context.getProject(), initialDir);
                if (selectedFiles.length > 0) {
                    List<String> paths = new ArrayList<>();
                    for (VirtualFile vf : selectedFiles) {
                        paths.add(vf.getPath());
                    }

                    CompletableFuture.runAsync(() -> {
                        try {
                            JsonObject importResult;
                            if (isCodex) {
                                importResult = CodexSkillService.importSkill(paths, scope, workspaceRoot);
                            } else {
                                importResult = SkillService.importSkills(paths, scope, workspaceRoot);
                            }
                            String resultJson = GSON.toJson(importResult);

                            ApplicationManager.getApplication().invokeLater(() -> {
                                callJavaScript("window.skillImportResult", escapeJs(resultJson));
                            });
                        } catch (Exception e) {
                            LOG.error("[SkillHandler] Import skill failed: " + e.getMessage(), e);
                            JsonObject errorResult = new JsonObject();
                            errorResult.addProperty("success", false);
                            errorResult.addProperty("error", e.getMessage());
                            ApplicationManager.getApplication().invokeLater(() -> {
                                callJavaScript("window.skillImportResult", escapeJs(GSON.toJson(errorResult)));
                            });
                        }
                    }, AppExecutorUtil.getAppExecutorService());
                }
            });
        } catch (Exception e) {
            LOG.error("[SkillHandler] Failed to handle import skill: " + e.getMessage(), e);
        }
    }

    /**
     * Delete a skill. Dispatches to CodexSkillService or SkillService based on provider.
     */
    private void handleDeleteSkill(String content) {
        try {
            JsonObject json = GSON.fromJson(content, JsonObject.class);
            String skillName = json.get("name").getAsString();
            String scope = json.has("scope") ? json.get("scope").getAsString() : "global";
            boolean enabled = json.has("enabled") ? json.get("enabled").getAsBoolean() : true;
            boolean isCodex = "codex".equalsIgnoreCase(context.getCurrentProvider());
            String workspaceRoot = workspaceRoot(isCodex);

            CompletableFuture.runAsync(() -> {
                try {
                    JsonObject result;
                    if (isCodex) {
                        String skillPath = json.has("skillPath") ? json.get("skillPath").getAsString() : null;
                        // Validate skillPath: reject traversal sequences, null bytes, and non-normalized paths
                        if (skillPath != null && !isPathClean(skillPath)) {
                            result = new JsonObject();
                            result.addProperty("success", false);
                            result.addProperty("error", "Invalid skill path");
                        } else {
                            result = CodexSkillService.deleteSkill(skillName, scope, skillPath, workspaceRoot);
                            result.addProperty("skillPath", skillPath);
                        }
                    } else {
                        result = SkillService.deleteSkill(skillName, scope, enabled, workspaceRoot);
                    }
                    String resultJson = GSON.toJson(result);

                    ApplicationManager.getApplication().invokeLater(() -> {
                        callJavaScript("window.skillDeleteResult", escapeJs(resultJson));
                    });
                } catch (Exception e) {
                    LOG.error("[SkillHandler] Delete skill failed: " + e.getMessage(), e);
                    JsonObject errorResult = new JsonObject();
                    errorResult.addProperty("success", false);
                    errorResult.addProperty("error", e.getMessage());
                    ApplicationManager.getApplication().invokeLater(() -> {
                        callJavaScript("window.skillDeleteResult", escapeJs(GSON.toJson(errorResult)));
                    });
                }
            }, AppExecutorUtil.getAppExecutorService());
        } catch (Exception e) {
            LOG.error("[SkillHandler] Failed to delete skill: " + e.getMessage(), e);
            JsonObject errorResult = new JsonObject();
            errorResult.addProperty("success", false);
            errorResult.addProperty("error", e.getMessage());
            ApplicationManager.getApplication().invokeLater(() -> {
                callJavaScript("window.skillDeleteResult", escapeJs(GSON.toJson(errorResult)));
            });
        }
    }

    /**
     * Enable/disable a skill. Dispatches to CodexSkillService or SkillService based on provider.
     */
    private void handleToggleSkill(String content) {
        try {
            JsonObject json = GSON.fromJson(content, JsonObject.class);
            String skillName = json.get("name").getAsString();
            String skillId = json.has("id") ? json.get("id").getAsString() : null;
            String requestId = json.has("requestId") ? json.get("requestId").getAsString() : null;
            String scope = json.has("scope") ? json.get("scope").getAsString() : "global";
            boolean currentEnabled = json.has("enabled") ? json.get("enabled").getAsBoolean() : true;
            boolean isCodex = "codex".equalsIgnoreCase(context.getCurrentProvider());
            String workspaceRoot = workspaceRoot(isCodex);
            String skillPath = isCodex && json.has("skillPath") ? json.get("skillPath").getAsString() : null;

            CompletableFuture.runAsync(() -> {
                try {
                    JsonObject result;
                    if (isCodex) {
                        if (skillPath == null || skillPath.isEmpty()) {
                            result = new JsonObject();
                            result.addProperty("success", false);
                            result.addProperty("error", "skillPath is required for Codex skill toggle");
                        } else if (!isPathClean(skillPath)) {
                            result = new JsonObject();
                            result.addProperty("success", false);
                            result.addProperty("error", "Invalid skill path");
                        } else {
                            result = CodexSkillService.toggleSkill(skillPath, currentEnabled, workspaceRoot);
                            result.addProperty("skillPath", skillPath);
                        }
                        // The frontend's skillToggleResult handler clears its in-progress
                        // set by matching on result.name. CodexSkillService.toggleSkill only
                        // returns success/enabled and omits name, which would leave the row
                        // stuck in the spinning state forever. Echo the requested skill name
                        // so the frontend can clear the in-progress flag (mirrors the Claude
                        // SkillService.enableSkill/disableSkill contract).
                        if (!result.has("name") && skillName != null && !skillName.isEmpty()) {
                            result.addProperty("name", skillName);
                        }
                    } else {
                        result = SkillService.toggleSkill(skillName, scope, currentEnabled, workspaceRoot);
                    }
                    attachToggleCorrelation(result, skillId, requestId, skillName);
                    String resultJson = GSON.toJson(result);

                    ApplicationManager.getApplication().invokeLater(() -> {
                        callJavaScript("window.skillToggleResult", escapeJs(resultJson));
                    });
                } catch (Exception e) {
                    LOG.error("[SkillHandler] Toggle skill failed: " + e.getMessage(), e);
                    JsonObject errorResult = new JsonObject();
                    errorResult.addProperty("success", false);
                    errorResult.addProperty("error", e.getMessage());
                    attachToggleCorrelation(errorResult, skillId, requestId, skillName);
                    ApplicationManager.getApplication().invokeLater(() -> {
                        callJavaScript("window.skillToggleResult", escapeJs(GSON.toJson(errorResult)));
                    });
                }
            }, AppExecutorUtil.getAppExecutorService());
        } catch (Exception e) {
            LOG.error("[SkillHandler] Failed to toggle skill: " + e.getMessage(), e);
            JsonObject errorResult = new JsonObject();
            errorResult.addProperty("success", false);
            errorResult.addProperty("error", e.getMessage());
            attachToggleCorrelationFromContent(errorResult, content);
            ApplicationManager.getApplication().invokeLater(() -> {
                callJavaScript("window.skillToggleResult", escapeJs(GSON.toJson(errorResult)));
            });
        }
    }

    private static void attachToggleCorrelation(
            JsonObject result,
            String skillId,
            String requestId,
            String skillName) {
        if (skillId != null && !skillId.isEmpty()) {
            result.addProperty("id", skillId);
        }
        if (requestId != null && !requestId.isEmpty()) {
            result.addProperty("requestId", requestId);
        }
        result.addProperty("name", skillName);
    }

    private static void attachToggleCorrelationFromContent(JsonObject result, String content) {
        try {
            JsonObject request = GSON.fromJson(content, JsonObject.class);
            String skillId = request.has("id") && request.get("id").isJsonPrimitive()
                    ? request.get("id").getAsString()
                    : null;
            String skillName = request.has("name") && request.get("name").isJsonPrimitive()
                    ? request.get("name").getAsString()
                    : null;
            String requestId = request.has("requestId") && request.get("requestId").isJsonPrimitive()
                    ? request.get("requestId").getAsString()
                    : null;
            attachToggleCorrelation(result, skillId, requestId, skillName);
        } catch (Exception ignored) {
            // Invalid requests cannot be correlated safely.
        }
    }

    /**
     * Check if a path is free of traversal sequences and normalizes to itself.
     * This is a defense-in-depth check; individual service methods perform their own validation.
     */
    private static boolean isPathClean(String path) {
        if (path == null || path.isEmpty()) { return false; }
        if (path.contains("\0")) { return false; }
        try {
            Path original = Paths.get(path).toAbsolutePath();
            Path normalized = original.normalize();
            return original.toString().equals(normalized.toString());
        } catch (Exception e) {
            return false;
        }
    }

    /**
     * Check if a path is inside any legitimate skills directory.
     */
    private boolean isInsideSkillsDirectory(String path) {
        try {
            if ("codex".equalsIgnoreCase(context.getCurrentProvider())) {
                Path candidate = Paths.get(path);
                if (Files.isDirectory(candidate)) {
                    Path upper = candidate.resolve("SKILL.md");
                    candidate = Files.isRegularFile(upper) ? upper : candidate.resolve("skill.md");
                }
                return CodexSkillService.isToggleSkillPathAllowed(candidate.toString(), workspaceRoot(true));
            }
            Path normalized = Paths.get(path).toAbsolutePath().normalize();
            String userHome = NodeDetector.resolveHomeForFileOps();
            String projectBase = context.getProject().getBasePath();

            // Claude skills directories
            List<Path> validBases = new ArrayList<>();
            validBases.add(Paths.get(userHome, ".claude", "skills"));
            validBases.add(Paths.get(userHome, ".claude", "commands"));
            validBases.add(Paths.get(userHome, ".codemoss", "skills"));
            // Codex skills directories
            validBases.add(Paths.get(userHome, ".agents", "skills"));
            validBases.add(Paths.get(userHome, ".codex", "skills"));

            if (projectBase != null) {
                validBases.add(Paths.get(projectBase, ".claude", "skills"));
                validBases.add(Paths.get(projectBase, ".claude", "commands"));
                validBases.add(Paths.get(projectBase, ".agents", "skills"));
            }

            for (Path base : validBases) {
                if (normalized.startsWith(base.toAbsolutePath().normalize())) {
                    return true;
                }
            }
            return false;
        } catch (Exception e) {
            return false;
        }
    }

    /**
     * Open a skill in the editor.
     */
    private void handleOpenSkill(String content) {
        try {
            JsonObject json = GSON.fromJson(content, JsonObject.class);
            String skillPath = json.get("path").getAsString();

            // Validate path: reject traversal sequences, null bytes, and paths outside skills directories
            if (skillPath.contains("..") || skillPath.contains("\0")) {
                LOG.warn("[SkillHandler] Rejected open request with suspicious path: " + skillPath);
                return;
            }
            if (!isInsideSkillsDirectory(skillPath)) {
                LOG.warn("[SkillHandler] Rejected open request for path outside skills directories");
                return;
            }

            File skillFile = new File(skillPath);
            String targetPath = skillPath;

            // If it's a directory, try opening skill.md or SKILL.md
            if (skillFile.isDirectory()) {
                File skillMd = new File(skillFile, "skill.md");
                if (!skillMd.exists()) {
                    skillMd = new File(skillFile, "SKILL.md");
                }
                if (skillMd.exists()) {
                    targetPath = skillMd.getAbsolutePath();
                }
            }

            final String fileToOpen = targetPath;

            // Use ReadAction.nonBlocking() to find the file in a background thread
            ReadAction
                .nonBlocking(() -> {
                    // Find the file in a background thread (this is a slow operation)
                    return LocalFileSystem.getInstance().findFileByPath(NodeDetector.toVfsPath(fileToOpen));
                })
                .finishOnUiThread(com.intellij.openapi.application.ModalityState.defaultModalityState(), virtualFile -> {
                    // Open the file on the UI thread
                    if (virtualFile != null) {
                        FileEditorManager.getInstance(context.getProject()).openFile(virtualFile, true);
                    } else {
                        LOG.error("[SkillHandler] Cannot find file: " + fileToOpen);
                    }
                })
                .submit(AppExecutorUtil.getAppExecutorService());

        } catch (Exception e) {
            LOG.error("[SkillHandler] Failed to open skill: " + e.getMessage(), e);
        }
    }
}
