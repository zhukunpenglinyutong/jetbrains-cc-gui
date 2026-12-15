package com.github.claudecodegui.handler.context;

import com.github.claudecodegui.bridge.NodeDetector;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.module.Module;
import com.intellij.openapi.module.ModuleManager;
import com.intellij.openapi.module.ModuleType;
import com.intellij.openapi.module.ModuleUtilCore;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.roots.ModuleRootManager;
import com.intellij.openapi.vfs.LocalFileSystem;
import com.intellij.openapi.vfs.VirtualFile;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;

import java.lang.reflect.Method;
import java.util.Collection;

/**
 * Workspace context collector for multi-project workspace support.
 * Dynamically detects and reads workspace plugin data to provide
 * multi-directory/maven module information for AI context.
 */
public class WorkspaceContextCollector {

    private static final Logger LOG = Logger.getInstance(WorkspaceContextCollector.class);

    private static final String CLASS_SUBPROJECT_MANAGER =
        "com.intellij.ide.workspace.SubprojectManager";
    private static final String CLASS_SUBPROJECT_MANAGER_KT =
        "com.intellij.ide.workspace.SubprojectManagerKt";
    private static final String CLASS_SUBPROJECT =
        "com.intellij.ide.workspace.Subproject";
    private static final String CLASS_WORKSPACE_SETTINGS =
        "com.intellij.ide.workspace.WorkspaceSettings";
    private static final String CLASS_SUBPROJECT_INFO_PROVIDER =
        "com.intellij.openapi.project.workspace.SubprojectInfoProvider";

    private static final boolean WORKSPACE_PLUGIN_AVAILABLE = isWorkspacePluginAvailable();
    private static Method getSubprojectManagerMethod;
    private static Method getAllSubprojectsMethod;
    private static Method getSubprojectPathMethod;
    private static Method getSubprojectNameMethod;
    private static Method getSubprojectByPathMethod;
    private static Method getHandlerMethod;
    private static Class<?> subprojectClass;

    static {
        if (WORKSPACE_PLUGIN_AVAILABLE) {
            try {
                Class<?> subprojectManagerClass = Class.forName(CLASS_SUBPROJECT_MANAGER);
                Class<?> subprojectManagerKtClass = Class.forName(CLASS_SUBPROJECT_MANAGER_KT);
                subprojectClass = Class.forName(CLASS_SUBPROJECT);

                getSubprojectManagerMethod = subprojectManagerKtClass.getMethod(
                    "getSubprojectManager", Project.class);

                getAllSubprojectsMethod = subprojectManagerClass.getMethod(
                    "getAllSubprojects");

                getSubprojectPathMethod = subprojectClass.getMethod("getProjectPath");
                getSubprojectNameMethod = subprojectClass.getMethod("getName");

                getHandlerMethod = subprojectClass.getMethod("getHandler");

                getSubprojectByPathMethod = subprojectManagerClass.getMethod(
                    "getSubprojectByPath", String.class, boolean.class);

                LOG.info("Workspace plugin detected - multi-project context collection enabled");
            } catch (Exception e) {
                LOG.warn("Failed to load workspace plugin classes: " + e.getMessage());
            }
        }
    }

    private static boolean isWorkspacePluginAvailable() {
        try {
            Class.forName(CLASS_SUBPROJECT_MANAGER);
            Class.forName(CLASS_WORKSPACE_SETTINGS);
            return true;
        } catch (ClassNotFoundException e) {
            LOG.info("Workspace plugin not available - standard single-project mode");
            return false;
        }
    }

    /**
     * Collect workspace context information for the given project.
     *
     * @param project The current project.
     * @return JsonObject containing workspace information including subprojects.
     */
    public static @NotNull JsonObject collectWorkspaceContext(@Nullable Project project) {
        return collectWorkspaceContext(project, ContextCollector.computeDeadlineNanos(2000));
    }

    /** Collect modules and subprojects within the same deadline as the editor read. */
    public static @NotNull JsonObject collectWorkspaceContext(@Nullable Project project, long deadlineNanos) {
        JsonObject workspaceData = new JsonObject();

        if (project == null || ContextCollector.isDeadlineExceeded(deadlineNanos)) {
            return workspaceData;
        }

        try {
            // 1. Check if this is a multi-project workspace
            boolean isWorkspace = checkIsWorkspace(project);
            workspaceData.addProperty("isWorkspace", isWorkspace);

            if (!isWorkspace) {
                // If not a workspace, still collect module info for single project
                collectModuleInfo(project, workspaceData, deadlineNanos);
                return workspaceData;
            }

            // 2. Collect subprojects from workspace plugin
            JsonArray subprojects = collectSubprojects(project, deadlineNanos);
            workspaceData.add("subprojects", subprojects);
            if (subprojects.size() > 0) {
                LOG.debug("Collected " + subprojects.size() + " subprojects from workspace");
            } else {
                LOG.debug("No subprojects collected from workspace plugin");
            }

            // 3. Collect module information (may overlap with subprojects but provides more details)
            collectModuleInfo(project, workspaceData, deadlineNanos);

            if (ContextCollector.shouldStop(deadlineNanos)) { return workspaceData; }

            // 4. Determine which subproject the active file belongs to
            String projectBasePath = project.getBasePath();
            if (projectBasePath != null) {
                // Only translate to a WSL path when the configured node is a WSL binary,
                // mirroring ClaudeSDKBridge#normalizeCwdForNode; a native node keeps the path as-is.
                String nodePath = NodeDetector.getInstance().getCachedNodePath();
                String workspaceRoot = (nodePath != null && NodeDetector.isWslPath(nodePath))
                        ? NodeDetector.convertToWslPath(projectBasePath)
                        : projectBasePath;
                workspaceData.addProperty("workspaceRoot", workspaceRoot);
            }

        } catch (Throwable t) {
            ContextCollector.rethrowIfCanceled(t);
            LOG.warn("Failed to collect workspace context: " + t.getMessage(), t);
        }

        return workspaceData;
    }

    /**
     * Check if the project is a multi-project workspace.
     */
    private static boolean checkIsWorkspace(@NotNull Project project) {
        if (!WORKSPACE_PLUGIN_AVAILABLE || getSubprojectManagerMethod == null) {
            return false;
        }

        try {
            Object manager = getSubprojectManagerMethod.invoke(null, project);
            if (manager == null) {
                return false;
            }

            Class<?> workspaceSettingsClass = Class.forName(CLASS_WORKSPACE_SETTINGS);
            Method getServiceMethod = workspaceSettingsClass.getMethod("getInstance", Project.class);
            Object settings = getServiceMethod.invoke(null, project);

            if (settings != null) {
                Method isWorkspaceMethod = workspaceSettingsClass.getMethod("isWorkspace");
                return Boolean.TRUE.equals(isWorkspaceMethod.invoke(settings));
            }
        } catch (Exception e) {
            ContextCollector.rethrowIfCanceled(e);
            LOG.debug("Failed to check isWorkspace: " + e.getMessage());
        }

        return false;
    }

    /**
     * Collect subprojects from workspace plugin using reflection.
     */
    private static @NotNull JsonArray collectSubprojects(@NotNull Project project, long deadlineNanos) {
        JsonArray subprojectsArray = new JsonArray();

        if (!WORKSPACE_PLUGIN_AVAILABLE || ContextCollector.shouldStop(deadlineNanos)
                || getSubprojectManagerMethod == null || getAllSubprojectsMethod == null || subprojectClass == null) {
            return subprojectsArray;
        }

        try {
            Object manager = getSubprojectManagerMethod.invoke(null, project);
            if (manager == null) {
                return subprojectsArray;
            }

            Object subprojectsCollection = getAllSubprojectsMethod.invoke(manager);
            if (!(subprojectsCollection instanceof Collection)) {
                return subprojectsArray;
            }

            for (Object subproject : (Collection<?>) subprojectsCollection) {
                if (ContextCollector.shouldStop(deadlineNanos)) { break; }
                if (subprojectClass.isInstance(subproject)) {
                    JsonObject subprojectJson = new JsonObject();

                    String name = (String) getSubprojectNameMethod.invoke(subproject);
                    String path = (String) getSubprojectPathMethod.invoke(subproject);

                    if (name != null && path != null) {
                        subprojectJson.addProperty("name", name);
                        subprojectJson.addProperty("path", path);

                        String handlerType = getHandlerType(subproject);
                        if (handlerType != null) {
                            subprojectJson.addProperty("type", handlerType);
                        }

                        boolean isLoaded = checkSubprojectLoaded(subproject);
                        subprojectJson.addProperty("loaded", isLoaded);

                        subprojectsArray.add(subprojectJson);
                    }
                }
            }
        } catch (Exception e) {
            ContextCollector.rethrowIfCanceled(e);
            LOG.warn("Failed to collect subprojects: " + e.getMessage());
        }

        return subprojectsArray;
    }

    /**
     * Get the handler type for a subproject (Gradle, Maven, etc).
     */
    private static @Nullable String getHandlerType(@NotNull Object subproject) {
        if (getHandlerMethod == null) {
            return null;
        }

        try {
            Object handler = getHandlerMethod.invoke(subproject);

            if (handler != null) {
                String handlerClassName = handler.getClass().getSimpleName();
                if (handlerClassName.contains("Gradle")) {
                    return "Gradle";
                } else if (handlerClassName.contains("Maven")) {
                    return "Maven";
                } else if (handlerClassName.contains("Default")) {
                    return "Default";
                }
                return handlerClassName.replace("SubprojectHandler", "");
            }
        } catch (Exception e) {
            ContextCollector.rethrowIfCanceled(e);
            LOG.debug("Failed to get handler type: " + e.getMessage());
        }
        return null;
    }

    /**
     * Check if a subproject is loaded.
     * Resolves the isLoaded method against the actual handler class on each call,
     * because different handlers (Gradle, Maven, etc.) may declare it on different classes.
     * Method lookup is internally cached by the JVM, so the per-call cost is negligible.
     *
     * Returns {@code false} when the load state cannot be determined, so the prompt
     * surfaces a "[not loaded]" hint rather than silently claiming the subproject
     * is available — incorrectly asserting "loaded" misleads downstream reasoning.
     */
    private static boolean checkSubprojectLoaded(@NotNull Object subproject) {
        if (getHandlerMethod == null) {
            return false;
        }

        try {
            Object handler = getHandlerMethod.invoke(subproject);

            if (handler != null) {
                Method isLoadedMethod = handler.getClass().getMethod("isLoaded", subprojectClass);
                return Boolean.TRUE.equals(isLoadedMethod.invoke(handler, subproject));
            }
        } catch (Exception e) {
            ContextCollector.rethrowIfCanceled(e);
            LOG.debug("Failed to check subproject loaded status: " + e.getMessage());
        }
        return false;
    }

    /**
     * Collect module information from the project.
     * This works even without workspace plugin.
     */
    private static void collectModuleInfo(@NotNull Project project, @NotNull JsonObject workspaceData, long deadlineNanos) {
        if (ContextCollector.shouldStop(deadlineNanos)) { return; }
        try {
            Module[] modules = ModuleManager.getInstance(project).getModules();
            JsonArray modulesArray = new JsonArray();

            for (Module module : modules) {
                if (ContextCollector.shouldStop(deadlineNanos)) { break; }
                JsonObject moduleJson = new JsonObject();
                moduleJson.addProperty("name", module.getName());

                VirtualFile[] contentRoots = ModuleRootManager.getInstance(module).getContentRoots();
                if (contentRoots.length > 0) {
                    JsonArray rootsArray = new JsonArray();
                    for (VirtualFile root : contentRoots) {
                        if (ContextCollector.shouldStop(deadlineNanos)) { break; }
                        rootsArray.add(root.getPath());
                    }
                    moduleJson.add("contentRoots", rootsArray);
                }

                String moduleTypeName = getModuleTypeName(module);
                if (moduleTypeName != null) {
                    moduleJson.addProperty("type", moduleTypeName);
                }

                modulesArray.add(moduleJson);
            }

            if (modulesArray.size() > 0) {
                workspaceData.add("modules", modulesArray);
                LOG.debug("Collected " + modulesArray.size() + " modules");
            }
        } catch (Exception e) {
            ContextCollector.rethrowIfCanceled(e);
            LOG.warn("Failed to collect module info: " + e.getMessage());
        }
    }

    /**
     * Get module type name.
     * Resolves the module's type through the platform's public ModuleType API and returns
     * its identifier (e.g. JAVA_MODULE, WEB_MODULE), or null when unavailable.
     */
    private static @Nullable String getModuleTypeName(@NotNull Module module) {
        // Module#getModuleTypeName() is @ApiStatus.Internal; ModuleType.get(Module) is the
        // public replacement that resolves the module type through the platform.
        String id = ModuleType.get(module).getId();
        return id != null && !id.isEmpty() ? id : null;
    }

    /**
     * Determine which subproject a file belongs to.
     *
     * @param project The project.
     * @param filePath The file path to check.
     * @return The subproject name if found, null otherwise.
     */
    public static @Nullable String getSubprojectForFile(@Nullable Project project, @Nullable String filePath) {
        if (project == null || filePath == null) {
            return null;
        }

        // 1. Try using platform's SubprojectInfoProvider if available.
        //    Prefer resolving the actual Subproject.getName() over deriving the name from
        //    the path, because subproject display names may differ from their directory names.
        String subprojectPath = getSubprojectPathFromProvider(project, filePath);
        if (subprojectPath != null) {
            String name = getSubprojectNameByPath(project, subprojectPath);
            if (name != null) {
                return name;
            }
            return extractSubprojectNameFromPath(subprojectPath);
        }

        // 2. Try using workspace plugin's SubprojectManager directly with the file path
        String name = getSubprojectNameByPath(project, filePath);
        if (name != null) {
            return name;
        }

        // 3. Fallback: find module containing the file
        return getModuleForFile(project, filePath);
    }

    /**
     * Look up a Subproject by path via the workspace plugin and return its name.
     */
    private static @Nullable String getSubprojectNameByPath(@NotNull Project project, @NotNull String path) {
        if (!WORKSPACE_PLUGIN_AVAILABLE || getSubprojectManagerMethod == null
                || getSubprojectByPathMethod == null || subprojectClass == null) {
            return null;
        }
        try {
            Object manager = getSubprojectManagerMethod.invoke(null, project);
            if (manager == null) {
                return null;
            }
            Object subproject = getSubprojectByPathMethod.invoke(manager, path, false);
            if (subproject != null && subprojectClass.isInstance(subproject)) {
                return (String) getSubprojectNameMethod.invoke(subproject);
            }
        } catch (Exception e) {
            ContextCollector.rethrowIfCanceled(e);
            LOG.debug("Failed to get subproject name by path: " + e.getMessage());
        }
        return null;
    }

    /**
     * Get subproject path using platform's SubprojectInfoProvider (if available).
     * This class may not be available in all IntelliJ versions, so we use reflection.
     */
    private static @Nullable String getSubprojectPathFromProvider(@NotNull Project project, @NotNull String filePath) {
        try {
            Class<?> subprojectInfoProviderClass = Class.forName(CLASS_SUBPROJECT_INFO_PROVIDER);
            Method getServiceMethod = subprojectInfoProviderClass.getMethod("getInstance", Project.class);
            Object provider = getServiceMethod.invoke(null, project);

            if (provider != null) {
                VirtualFile file = LocalFileSystem.getInstance().findFileByPath(NodeDetector.toVfsPath(filePath));
                if (file != null) {
                    Method getPathMethod = subprojectInfoProviderClass.getMethod(
                        "getSubprojectPath", Project.class, VirtualFile.class);
                    return (String) getPathMethod.invoke(provider, project, file);
                }
            }
        } catch (ClassNotFoundException e) {
            LOG.debug("SubprojectInfoProvider not available: " + e.getMessage());
        } catch (Exception e) {
            ContextCollector.rethrowIfCanceled(e);
            LOG.debug("Failed to get subproject path from provider: " + e.getMessage());
        }
        return null;
    }

    /**
     * Extract subproject name from path.
     * Trims all trailing slashes before taking the last path segment.
     */
    private static @Nullable String extractSubprojectNameFromPath(@NotNull String path) {
        String trimmed = path;
        while (trimmed.endsWith("/")) {
            trimmed = trimmed.substring(0, trimmed.length() - 1);
        }
        if (trimmed.isEmpty()) {
            return null;
        }
        int lastSlash = trimmed.lastIndexOf('/');
        if (lastSlash >= 0) {
            return trimmed.substring(lastSlash + 1);
        }
        return trimmed;
    }

    /**
     * Get the module name for a file.
     */
    private static @Nullable String getModuleForFile(@NotNull Project project, @NotNull String filePath) {
        try {
            VirtualFile file = LocalFileSystem.getInstance().findFileByPath(NodeDetector.toVfsPath(filePath));
            if (file != null) {
                Module module = ModuleUtilCore.findModuleForFile(file, project);
                if (module != null) {
                    return module.getName();
                }
            }
        } catch (Exception e) {
            ContextCollector.rethrowIfCanceled(e);
            LOG.debug("Failed to get module for file: " + e.getMessage());
        }
        return null;
    }
}
