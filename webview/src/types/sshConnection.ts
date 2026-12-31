/** How an SSH connection signs in. */
export type SshAuthMethod = 'defaultKey' | 'keyFile' | 'password' | 'pem';

/** A saved SSH connection, as Java lists it. Passwords never reach the webview. */
export interface SshConnection {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  remoteDir: string;
  claudeCommand: string;
  authMethod: SshAuthMethod;
  keyPath?: string;
  /** Password connections only: whether a password is stored. */
  hasPassword?: boolean;
}

/** The dialog's form. An empty password on edit keeps the stored one. */
export interface SshConnectionForm {
  id?: string;
  name: string;
  host: string;
  port: string;
  user: string;
  remoteDir: string;
  claudeCommand: string;
  authMethod: SshAuthMethod;
  keyPath: string;
  password: string;
}

/** Pushed by Java through window.updateRemoteTargets. */
export interface RemoteTargetsState {
  connections: SshConnection[];
  /** Connection the session runs on; '' = this machine. */
  selectedId: string;
  /** True once the session started: its transcript lives on the machine it ran on. */
  locked: boolean;
}

export interface SshConnectionSaveResult {
  success: boolean;
  connection?: SshConnection;
  error?: string;
}

export interface SshConnectionTestResult {
  success: boolean;
  version?: string;
  error?: string;
}
