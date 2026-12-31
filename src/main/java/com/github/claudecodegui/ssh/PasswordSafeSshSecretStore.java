package com.github.claudecodegui.ssh;

import com.intellij.credentialStore.CredentialAttributes;
import com.intellij.credentialStore.CredentialAttributesKt;
import com.intellij.credentialStore.Credentials;
import com.intellij.ide.passwordSafe.PasswordSafe;

/**
 * Keeps SSH passwords in the IDE's PasswordSafe: the macOS Keychain, the Windows
 * Credential Manager, or the encrypted KeePass database / Secret Service on Linux,
 * according to Settings | Appearance &amp; Behavior | System Settings | Passwords.
 */
public final class PasswordSafeSshSecretStore implements SshSecretStore {

    private static final String SERVICE_SUBSYSTEM = "CC GUI SSH";

    private static CredentialAttributes attributes(String connectionId) {
        return new CredentialAttributes(CredentialAttributesKt.generateServiceName(SERVICE_SUBSYSTEM, connectionId));
    }

    @Override
    public String getPassword(String connectionId) {
        return PasswordSafe.getInstance().getPassword(attributes(connectionId));
    }

    @Override
    public void setPassword(String connectionId, String password) {
        Credentials credentials = password == null || password.isEmpty()
                ? null
                : new Credentials(connectionId, password);
        PasswordSafe.getInstance().set(attributes(connectionId), credentials);
    }
}
