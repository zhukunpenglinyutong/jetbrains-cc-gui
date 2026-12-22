package com.github.claudecodegui.skill;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFileAttributeView;
import java.util.Set;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assume.assumeFalse;
import static org.junit.Assume.assumeTrue;

public class SkillServiceDirectoryTest {
    @Rule public final TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void missingAndEmptyDirectoriesAreValid() throws Exception {
        Path root = tmp.newFolder().toPath();
        assertEquals(0, SkillService.getSkillsByScope("local", root.toString()).size());
        Files.createDirectories(root.resolve(".claude/skills"));
        assertEquals(0, SkillService.getSkillsByScope("local", root.toString()).size());
    }

    @Test
    public void inaccessibleDirectoryOrParentFailsUntilAccessIsRestored() throws Exception {
        Path root = tmp.newFolder().toPath();
        Path skills = Files.createDirectories(root.resolve(".claude/skills"));
        assumeTrue(Files.getFileAttributeView(skills, PosixFileAttributeView.class) != null);
        Files.writeString(Files.createDirectory(skills.resolve("demo")).resolve("SKILL.md"),
                "---\nname: demo\ndescription: Example\n---\n");
        for (Path directory : new Path[]{skills, skills.getParent()}) {
            var permissions = Files.getPosixFilePermissions(directory);
            try {
                Files.setPosixFilePermissions(directory, Set.of());
                assumeFalse(Files.isReadable(skills));
                assertThrows(IllegalStateException.class, () -> SkillService.getSkillsByScope("local", root.toString()));
            } finally {
                Files.setPosixFilePermissions(directory, permissions);
            }
            assertEquals(1, SkillService.getSkillsByScope("local", root.toString()).size());
        }
    }
}
