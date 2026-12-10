package com.github.claudecodegui.pet.office;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;

/** Resolves the local Codex pet directory without following redirected directories. */
public final class PetOfficeAssetRoot {
    private PetOfficeAssetRoot() { }

    public static Path resolvePets(Path userHome) throws IOException {
        Path canonical = userHome.toAbsolutePath().normalize().resolve(".codex");
        Path current = canonical.getRoot();
        for (Path part : canonical) {
            current = current.resolve(part);
            BasicFileAttributes attributes = Files.readAttributes(current, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
            if (!attributes.isDirectory() || attributes.isSymbolicLink() || attributes.isOther()) {
                throw new IOException("ASSET_ROOT_UNVERIFIED");
            }
        }
        if (!canonical.equals(canonical.toRealPath())) {
            throw new IOException("ASSET_ROOT_UNVERIFIED");
        }
        return canonical.resolve("pets");
    }
}
