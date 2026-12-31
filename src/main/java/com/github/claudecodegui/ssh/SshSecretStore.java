package com.github.claudecodegui.ssh;

/**
 * Where SSH connection passwords are kept. Passwords never go into config.json.
 */
public interface SshSecretStore {

    /** The stored password, or null when there is none. */
    String getPassword(String connectionId);

    /** Store {@code password}; a null or empty value removes the entry. */
    void setPassword(String connectionId, String password);

    default void removePassword(String connectionId) {
        setPassword(connectionId, null);
    }
}
