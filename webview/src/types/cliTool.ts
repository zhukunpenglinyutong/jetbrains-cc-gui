/**
 * Headless CLI tools shown under Settings → Provider Management → CLI.
 * Missing tools require manual installation. Updates require an explicit user action.
 */

export type CliToolId = 'codex' | 'grok' | 'kimi' | 'opencode' | 'pi' | 'dsh' | 'omp' | 'minimax' | 'gemini' | 'zcode' | 'devin';

export interface CliToolStatus {
  id: CliToolId;
  name: string;
  binaryName: string;
  installed: boolean;
  version?: string;
  path?: string;
  error?: string;
}

export type CliStatusMap = Partial<Record<CliToolId, CliToolStatus>>;

export interface CliToolDefinition {
  id: CliToolId;
  /** i18n key for display name */
  nameKey: string;
  /** i18n key for short description */
  descriptionKey: string;
  /** Binary name users should find on PATH */
  binaryName: string;
  /** Docs / homepage URL */
  docsUrl: string;
  /** Primary install command (macOS / Linux), or omit to link to the install guide. */
  installCommand?: string;
  /** Optional Windows PowerShell install command */
  installCommandWindows?: string;
  /** Optional secondary install command (e.g. npm) */
  altInstallCommand?: string;
}

/**
 * Static catalog. Install commands match each CLI's official docs
 * and are shown in a dialog — never executed by the plugin.
 */
export const CLI_TOOL_DEFINITIONS: CliToolDefinition[] = [
  {
    id: 'codex',
    nameKey: 'settings.cli.tools.codex.name',
    descriptionKey: 'settings.cli.tools.codex.description',
    binaryName: 'codex',
    docsUrl: 'https://learn.chatgpt.com/docs/codex/cli#getting-started',
    installCommand: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
    installCommandWindows: 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"',
    altInstallCommand: 'npm install -g @openai/codex',
  },
  {
    id: 'grok',
    nameKey: 'settings.cli.tools.grok.name',
    descriptionKey: 'settings.cli.tools.grok.description',
    binaryName: 'grok',
    docsUrl: 'https://x.ai/cli',
    installCommand: 'curl -fsSL https://x.ai/cli/install.sh | bash',
  },
  {
    id: 'kimi',
    nameKey: 'settings.cli.tools.kimi.name',
    descriptionKey: 'settings.cli.tools.kimi.description',
    binaryName: 'kimi',
    docsUrl: 'https://github.com/MoonshotAI/kimi-code',
    installCommand: 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
    installCommandWindows: 'irm https://code.kimi.com/kimi-code/install.ps1 | iex',
    altInstallCommand: 'npm install -g @moonshot-ai/kimi-code',
  },
  {
    id: 'opencode',
    nameKey: 'settings.cli.tools.opencode.name',
    descriptionKey: 'settings.cli.tools.opencode.description',
    binaryName: 'opencode',
    docsUrl: 'https://opencode.ai/docs/',
    installCommand: 'curl -fsSL https://opencode.ai/install | bash',
    altInstallCommand: 'npm i -g opencode-ai',
  },
  {
    id: 'pi',
    nameKey: 'settings.cli.tools.pi.name',
    descriptionKey: 'settings.cli.tools.pi.description',
    binaryName: 'pi',
    docsUrl: 'https://pi.dev/',
    installCommand: 'curl -fsSL https://pi.dev/install.sh | sh',
    altInstallCommand: 'npm install -g @earendil-works/pi-coding-agent',
  },
  {
    id: 'dsh',
    nameKey: 'settings.cli.tools.dsh.name',
    descriptionKey: 'settings.cli.tools.dsh.description',
    binaryName: 'dsh',
    docsUrl: 'https://github.com/deepseek-ai/dsh',
    installCommand: 'npm i -g @deepseek-ai/dsh',
  },
  {
    id: 'omp',
    nameKey: 'settings.cli.tools.omp.name',
    descriptionKey: 'settings.cli.tools.omp.description',
    binaryName: 'omp',
    docsUrl: 'https://omp.sh/',
    installCommand: 'curl -fsSL https://omp.sh/install.sh | sh',
    altInstallCommand: 'npm install -g @oh-my-pi/pi-coding-agent',
  },
  {
    id: 'gemini',
    nameKey: 'settings.cli.tools.gemini.name',
    descriptionKey: 'settings.cli.tools.gemini.description',
    binaryName: 'agy',
    docsUrl: 'https://antigravity.google/docs/cli/install/',
    installCommand: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    installCommandWindows: 'irm https://antigravity.google/cli/install.ps1 | iex',
  },
  {
    id: 'minimax',
    nameKey: 'settings.cli.tools.minimax.name',
    descriptionKey: 'settings.cli.tools.minimax.description',
    binaryName: 'minimax / mcode',
    // npmjs.com is a Cloudflare-guarded SPA that renders blank inside the
    // IDE's JCEF browser; the npmmirror package page serves the same official
    // README server-side and is reachable in CN.
    docsUrl: 'https://www.npmmirror.com/package/@minimax-ai/code',
    installCommand: 'npm install -g @minimax-ai/code',
    installCommandWindows: 'npm install -g @minimax-ai/code',
  },
  {
    id: 'zcode',
    nameKey: 'settings.cli.tools.zcode.name',
    descriptionKey: 'settings.cli.tools.zcode.description',
    binaryName: 'zcode',
    docsUrl: 'https://zcode.z.ai/cn',
    // Desktop app, not a shell-installable CLI — install is downloading the
    // app from the site, so the "command" slot carries the download page.
    installCommand: 'https://zcode.z.ai/cn',
    installCommandWindows: 'https://zcode.z.ai/cn',
  },
  {
    id: 'devin',
    nameKey: 'settings.cli.tools.devin.name',
    descriptionKey: 'settings.cli.tools.devin.description',
    binaryName: 'devin',
    docsUrl: 'https://docs.devin.ai/cli',
  },
];
