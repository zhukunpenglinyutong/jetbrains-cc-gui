import { useState, useEffect, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { McpServer, McpServerSpec } from '../../types/mcp';

const codexOptions = ['startup_timeout_sec', 'tool_timeout_sec', 'enabled_tools', 'disabled_tools'] as const;

interface McpServerDialogProps {
  server?: McpServer | null;
  existingIds?: string[];
  currentProvider?: 'claude' | 'codex' | string;
  onClose: () => void;
  onSave: (server: McpServer) => void | Promise<boolean>;
}

/**
 * MCP Server Configuration Dialog (Add/Edit)
 * Supports both Claude and Codex providers
 */
export function McpServerDialog({ server, existingIds = [], currentProvider = 'claude', onClose, onSave }: McpServerDialogProps) {
  const { t } = useTranslation();
  const isCodexMode = currentProvider === 'codex';
  const [saveMode, setSaveMode] = useState<'edit' | 'locked' | null>(null);
  const saving = saveMode !== null;
  const generation = useRef(0);
  const draftRevision = useRef(0);
  const drafts = useRef(new Map<boolean, string>());
  const close = () => {
    generation.current++;
    onClose();
  };
  const [editGlobal, setEditGlobal] = useState(false);
  const [jsonContent, setJsonContent] = useState('');
  const [parseError, setParseError] = useState('');
  const editorRef = useRef<HTMLTextAreaElement>(null);

  // Placeholder examples based on provider
  const claudePlaceholder = `// demo:
// {
//   "mcpServers": {
//     "example-server": {
//       "command": "npx",
//       "args": [
//         "-y",
//         "mcp-server-example"
//       ]
//     }
//   }
// }`;

  const codexPlaceholder = `// Codex MCP Server Example:
// {
//   "mcpServers": {
//     "context7": {
//       "command": "npx",
//       "args": ["-y", "@upstash/context7-mcp"],
//       "env": {
//         "CONTEXT7_API_KEY": "your-api-key"
//       },
//       "startup_timeout_sec": 20,
//       "tool_timeout_sec": 60
//     }
//   }
// }`;

  const placeholder = isCodexMode ? codexPlaceholder : claudePlaceholder;

  // Calculate line count
  const lineCount = Math.max((jsonContent || placeholder).split('\n').length, 12);

  // Validate whether JSON is valid
  const isValid = useCallback(() => {
    if (!jsonContent.trim()) return false;

    // Remove comment lines
    const cleanedContent = jsonContent
      .split('\n')
      .filter(line => !line.trim().startsWith('//'))
      .join('\n');

    if (!cleanedContent.trim()) return false;

    try {
      const parsed = JSON.parse(cleanedContent);
      // Validate structure
      if (parsed.mcpServers && typeof parsed.mcpServers === 'object') {
        return Object.keys(parsed.mcpServers).length > 0;
      }
      // Direct server config (has command or url)
      if (parsed.command || parsed.url) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }, [jsonContent]);

  // Handle input
  const handleInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    draftRevision.current++;
    setJsonContent(e.target.value);
    setParseError('');
  };

  // Handle Tab key
  const handleTab = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Tab') {
      if (e.currentTarget.readOnly) return;
      e.preventDefault();
      const textarea = editorRef.current;
      if (!textarea) return;

      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const value = textarea.value;

      draftRevision.current++;
      setJsonContent(value.substring(0, start) + '  ' + value.substring(end));

      setTimeout(() => {
        textarea.selectionStart = textarea.selectionEnd = start + 2;
      }, 0);
    }
  };

  // Parse JSON configuration
  const parseConfig = (): McpServer[] | null => {
    try {
      // Remove comment lines
      const cleanedContent = jsonContent
        .split('\n')
        .filter(line => !line.trim().startsWith('//'))
        .join('\n');

      const parsed = JSON.parse(cleanedContent);
      const servers: McpServer[] = [];
      const entries: [string, McpServerSpec][] = parsed.mcpServers
        ? Object.entries(parsed.mcpServers)
        : [[server?.id ?? `server-${Date.now()}`, parsed]];
      if (server && entries.length !== 1) {
        setParseError(t('mcp.serverDialog.errors.unrecognizedFormat'));
        return null;
      }

      for (const [id, config] of entries) {
        if (id !== server?.id && existingIds.includes(id)) {
          setParseError(t('mcp.serverDialog.errors.idExists', { id }));
          return null;
        }
        if (!id.trim() || !config || typeof config !== 'object' || Array.isArray(config)
          || (config.name !== undefined && typeof config.name !== 'string')
          || (isCodexMode && config.headers !== undefined && config.http_headers !== undefined)
          || (config.enabled !== undefined && typeof config.enabled !== 'boolean')) {
          setParseError(t('mcp.serverDialog.errors.unrecognizedFormat'));
          return null;
        }
        const hasCommand = typeof config.command === 'string' && Boolean(config.command.trim());
        const hasUrl = typeof config.url === 'string' && Boolean(config.url.trim());
        const invalidTools = isCodexMode && [config.enabled_tools, config.disabled_tools].some(value =>
          value !== undefined && (!Array.isArray(value) || value.some(tool => typeof tool !== 'string' || !tool.trim())));
        const invalidTimeout = isCodexMode && [config.startup_timeout_sec, config.tool_timeout_sec].some(value =>
          value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0));
        const invalidList = [config.args, config.env_vars].some(value => value !== undefined
          && (!Array.isArray(value) || value.some(item => typeof item !== 'string')));
        const invalidMap = [config.env, config.headers, config.http_headers, config.env_http_headers].some(value =>
          value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value)
            || Object.values(value).some(item => typeof item !== 'string')));
        if (hasCommand === hasUrl || invalidTools || invalidTimeout || invalidMap || invalidList) {
          setParseError(t('mcp.serverDialog.errors.unrecognizedFormat') + ' (' + id + ')');
          return null;
        }
        const { name, enabled, ...spec } = config;
        if (!isCodexMode && server?.globalDisabled && enabled === true && !editGlobal) {
          setParseError(t('mcp.globalEnableRequired'));
          return null;
        }
        if (!isCodexMode && name !== undefined) spec.name = name;
        if (!server || isCodexMode) spec.type ??= spec.command ? 'stdio' : 'http';
        const entry: McpServer = {
          id,
          name: name || (server?.name !== server?.id && server?.name) || id,
          server: spec,
          apps: server?.apps ?? { claude: !isCodexMode, codex: isCodexMode, gemini: false },
          enabled: enabled ?? (editGlobal ? !server?.globalDisabled : server?.enabled ?? true),
        };
        if (isCodexMode) {
          if (spec.headers !== undefined) {
            spec.http_headers = spec.headers;
            delete spec.headers;
          }
          for (const key of codexOptions) {
            const value = spec[key];
            if (value !== undefined) entry[key] = value;
            delete spec[key];
          }
        }
        servers.push(entry);
      }

      if (servers.length === 0) {
        setParseError(t('mcp.serverDialog.errors.unrecognizedFormat'));
        return null;
      }

      return servers;
    } catch (e) {
      setParseError(t('mcp.serverDialog.errors.jsonParseError', { message: (e as Error).message }));
      return null;
    }
  };

  // Confirm and save
  const handleConfirm = async () => {
    const servers = parseConfig();
    if (!servers) return;

    const revision = draftRevision.current;
    const batch = ++generation.current;
    // Only an in-place edit can reuse the same dialog after a successful write.
    setSaveMode(server && !server.shadowedGlobal && server.id === servers[0].id ? 'edit' : 'locked');
    try {
      // Save servers one by one
      for (const [index, srv] of servers.entries()) {
        if (editGlobal) srv.editShadowedGlobal = true;
        const saved = await onSave(srv);
        if (generation.current !== batch || revision !== draftRevision.current) return;
        if (saved === false) {
          if (index > 0) {
            const remaining = JSON.parse(jsonContent.split('\n')
              .filter(line => !line.trim().startsWith('//')).join('\n')).mcpServers;
            for (const saved of servers.slice(0, index)) delete remaining[saved.id];
            setJsonContent(JSON.stringify({ mcpServers: remaining }, null, 2));
          }
          return;
        }
      }
      close();
    } finally {
      if (generation.current === batch) setSaveMode(null);
    }
  };

  // Retire a batch when its dialog is replaced, including a same-name edit.
  useEffect(() => {
    drafts.current.clear();
    setEditGlobal(false);
    setSaveMode(null);
    if (server) {
      const config: McpServerSpec = { ...server.server, enabled: server.enabled ?? true };
      if (isCodexMode) {
        for (const key of codexOptions) {
          if (server[key] !== undefined) config[key] = server[key];
        }
      }
      setJsonContent(JSON.stringify({ mcpServers: { [server.id]: config } }, null, 2));
    }
    return () => { generation.current++; };
  }, [server, isCodexMode]);

  // Close on overlay click
  const handleOverlayClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) {
      close();
    }
  };

  return (
    <div className="dialog-overlay" onClick={handleOverlayClick}>
      <div className="dialog mcp-server-dialog">
        <div className="dialog-header">
          {server?.sourceScope && <label>
            {t('mcp.source')} {server.shadowedGlobal ? <select disabled={saving} value={editGlobal ? 'global' : 'project'}
              onChange={event => {
                const global = event.target.value === 'global';
                drafts.current.set(editGlobal, jsonContent);
                setEditGlobal(global);
                const config = global
                  ? { ...server.shadowedGlobal, enabled: !server.globalDisabled }
                  : { ...server.server, enabled: server.enabled ?? true };
                setJsonContent(drafts.current.get(global) ?? JSON.stringify({ mcpServers: { [server.id]: config } }, null, 2));
              }}>
              <option value="project">{t('mcp.projectSource')}</option>
              <option value="global">{t('mcp.globalSource')}</option>
            </select> : t(server.sourceScope === 'project' ? 'mcp.projectSource' : 'mcp.globalSource')}
            {server.globalDisabled && <span> {t('mcp.globalDisabled')}</span>}
            {server.projectDisabled && <span> {t('mcp.projectDisabled')}</span>}
          </label>}
          <h3>{server ? t('mcp.serverDialog.editTitle') : t('mcp.serverDialog.addTitle')}</h3>
          <div className="header-actions">
            <button className="mode-btn active">
              {t('mcp.serverDialog.rawConfig')}
            </button>
            <button className="close-btn" onClick={close}>
              <span className="codicon codicon-close"></span>
            </button>
          </div>
        </div>

        <div className="dialog-body">
          <p className="dialog-desc">
            {t('mcp.serverDialog.description')}
          </p>

          <div className="json-editor">
            <div className="line-numbers">
              {Array.from({ length: lineCount }, (_, i) => (
                <div key={i + 1} className="line-num">{i + 1}</div>
              ))}
            </div>
            <textarea
              ref={editorRef}
              readOnly={saveMode === 'locked'}
              value={jsonContent}
              className="json-textarea"
              placeholder={placeholder}
              spellCheck="false"
              onChange={handleInput}
              onKeyDown={handleTab}
            />
          </div>

          {parseError && (
            <div className="error-message">
              <span className="codicon codicon-error"></span>
              {parseError}
            </div>
          )}
        </div>

        <div className="dialog-footer">
          <div className="footer-hint">
            <span className="codicon codicon-info"></span>
            {t('mcp.serverDialog.securityWarning')}
          </div>
          <div className="footer-actions">
            <button className="btn btn-secondary" onClick={close}>{t('common.cancel')}</button>
            <button
              className="btn btn-primary"
              onClick={handleConfirm}
              disabled={!isValid() || saving}
            >
              {saving && <span className="codicon codicon-loading codicon-modifier-spin"></span>}
              {saving ? t('mcp.serverDialog.saving') : t('common.confirm')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
