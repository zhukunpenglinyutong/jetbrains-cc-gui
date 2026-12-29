package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.settings.CodemossSettingsService;
import org.junit.Test;

import static org.junit.Assert.assertEquals;

public class McpServerHandlerProjectPathTest {

    @Test
    public void usesTheChatWorkingDirectoryWithTheSlashesOfTheProjectKeys() {
        assertEquals("/work/app/backend", projectPath("/work/app/backend"));
        assertEquals("C:/work/app/backend", projectPath("C:\\work\\app\\backend"));
        assertEquals(null, projectPath(null));
    }

    private static String projectPath(String workingDirectory) {
        HandlerContext context = new HandlerContext(null, null, null, new CodemossSettingsService() {
            @Override
            public String getEffectiveWorkingDirectory(String projectPath) {
                return workingDirectory;
            }
        }, null);
        return new McpServerHandler(context).resolveProjectPath();
    }
}
