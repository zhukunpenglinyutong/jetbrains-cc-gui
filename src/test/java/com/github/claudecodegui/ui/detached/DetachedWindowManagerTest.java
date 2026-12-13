package com.github.claudecodegui.ui.detached;

import com.intellij.openapi.project.Project;
import com.intellij.openapi.util.UserDataHolderBase;
import org.junit.Test;

import java.lang.reflect.Proxy;
import java.util.concurrent.atomic.AtomicReference;

import static com.github.claudecodegui.ui.detached.DetachedWindowManager.projectKey;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;

public class DetachedWindowManagerTest {
    @Test
    public void reopeningTheSamePathDoesNotShareDetachedWindowsWithTheClosingProject() {
        AtomicReference<String> path = new AtomicReference<>("/workspace/demo");
        Project closing = project(path);
        Project reopened = project(path);
        assertNotEquals(projectKey(closing), projectKey(reopened));
    }

    @Test
    public void sameNameProjectsStayIndependentWhenTheirBasePathsBecomeAvailable() {
        AtomicReference<String> path = new AtomicReference<>();
        Project first = project(path);
        Project second = project(path);
        String key = projectKey(first);
        assertNotEquals(key, projectKey(second));
        path.set("/workspace/demo");
        assertEquals(key, projectKey(first));
    }

    private static Project project(AtomicReference<String> path) {
        UserDataHolderBase data = new UserDataHolderBase();
        return (Project) Proxy.newProxyInstance(Project.class.getClassLoader(), new Class<?>[]{Project.class},
                (proxy, method, args) -> switch (method.getName()) {
                    case "getName" -> "demo";
                    case "getBasePath" -> path.get();
                    case "getUserData", "putUserData" -> method.invoke(data, args);
                    default -> throw new AssertionError(method);
                });
    }
}
