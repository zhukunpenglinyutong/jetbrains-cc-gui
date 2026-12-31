import { useState, useCallback } from 'react';
import type { UiFontConfig, CodeFontConfig } from '../../../types/uiFontConfig';
import { sendToJava } from './settingsMessage';

function usePaths() {
  // Node.js path
  const [nodePath, setNodePath] = useState('');
  const [nodeVersion, setNodeVersion] = useState<string | null>(null);
  const [minNodeVersion, setMinNodeVersion] = useState(18);
  const [savingNodePath, setSavingNodePath] = useState(false);

  // Custom Claude CLI path (overrides bundled SDK when set)
  const [claudeCliPath, setClaudeCliPath] = useState('');
  const [savingClaudeCliPath, setSavingClaudeCliPath] = useState(false);
  const [claudeConfigDir, setClaudeConfigDir] = useState('');
  const [savingClaudeConfigDir, setSavingClaudeConfigDir] = useState(false);

  // Working directory configuration
  const [workingDirectory, setWorkingDirectory] = useState('');
  const [savingWorkingDirectory, setSavingWorkingDirectory] = useState(false);

  const handleSaveNodePath = useCallback(() => {
    setSavingNodePath(true);
    const payload = { path: (nodePath || '').trim() };
    sendToJava(`set_node_path:${JSON.stringify(payload)}`);
  }, [nodePath]);

  const handleSaveClaudeCliPath = useCallback(() => {
    setSavingClaudeCliPath(true);
    const payload = { path: (claudeCliPath || '').trim() };
    sendToJava(`set_claude_cli_path:${JSON.stringify(payload)}`);
  }, [claudeCliPath]);

  const handleSaveClaudeConfigDir = useCallback(() => {
    setSavingClaudeConfigDir(true);
    const payload = { path: (claudeConfigDir || '').trim() };
    sendToJava(`set_claude_config_dir:${JSON.stringify(payload)}`);
  }, [claudeConfigDir]);

  const handleSaveWorkingDirectory = useCallback(() => {
    setSavingWorkingDirectory(true);
    const payload = { customWorkingDir: (workingDirectory || '').trim() };
    sendToJava(`set_working_directory:${JSON.stringify(payload)}`);
  }, [workingDirectory]);

  return {
    state: {
      nodePath,
      setNodePath,
      nodeVersion,
      setNodeVersion,
      minNodeVersion,
      setMinNodeVersion,
      savingNodePath,
      setSavingNodePath,
      claudeCliPath,
      setClaudeCliPath,
      savingClaudeCliPath,
      setSavingClaudeCliPath,
      claudeConfigDir,
      setClaudeConfigDir,
      savingClaudeConfigDir,
      setSavingClaudeConfigDir,
      workingDirectory,
      setWorkingDirectory,
      savingWorkingDirectory,
      setSavingWorkingDirectory,
    },
    actions: {
      handleSaveNodePath,
      handleSaveClaudeCliPath,
      handleSaveClaudeConfigDir,
      handleSaveWorkingDirectory,
    },
  };
}

function useFonts() {
  // IDEA editor font configuration (read-only display)
  const [editorFontConfig, setEditorFontConfig] = useState<
    | {
        fontFamily: string;
        fontSize: number;
        lineSpacing: number;
      }
    | undefined
  >();
  const [uiFontConfig, setUiFontConfig] = useState<UiFontConfig | undefined>();
  const [codeFontConfig, setCodeFontConfig] = useState<CodeFontConfig | undefined>();

  const handleUiFontSelectionChange = useCallback((selection: string) => {
    if (selection === 'followEditor') {
      sendToJava(`set_ui_font_config:${JSON.stringify({ mode: 'followEditor' })}`);
      return;
    }

    if (selection === 'customFile' && uiFontConfig?.customFontPath) {
      sendToJava(`set_ui_font_config:${JSON.stringify({
        mode: 'customFile',
        customFontPath: uiFontConfig.customFontPath,
      })}`);
    }
  }, [uiFontConfig?.customFontPath]);

  const handleSaveUiFontCustomPath = useCallback((path: string) => {
    sendToJava(`set_ui_font_config:${JSON.stringify({
      mode: 'customFile',
      customFontPath: path,
    })}`);
  }, []);

  const handleBrowseUiFontFile = useCallback(() => {
    sendToJava('browse_ui_font_file:');
  }, []);

  const handleCodeFontSelectionChange = useCallback((selection: string) => {
    if (selection === 'followEditor') {
      sendToJava(`set_code_font_config:${JSON.stringify({ mode: 'followEditor' })}`);
      return;
    }

    if (selection === 'customFile' && codeFontConfig?.customFontPath) {
      sendToJava(`set_code_font_config:${JSON.stringify({
        mode: 'customFile',
        customFontPath: codeFontConfig.customFontPath,
      })}`);
    }
  }, [codeFontConfig?.customFontPath]);

  const handleSaveCodeFontCustomPath = useCallback((path: string) => {
    sendToJava(`set_code_font_config:${JSON.stringify({
      mode: 'customFile',
      customFontPath: path,
    })}`);
  }, []);

  const handleBrowseCodeFontFile = useCallback(() => {
    sendToJava('browse_code_font_file:');
  }, []);

  return {
    state: {
      editorFontConfig,
      setEditorFontConfig,
      uiFontConfig,
      setUiFontConfig,
      codeFontConfig,
      setCodeFontConfig,
    },
    actions: {
      handleUiFontSelectionChange,
      handleSaveUiFontCustomPath,
      handleBrowseUiFontFile,
      handleCodeFontSelectionChange,
      handleSaveCodeFontCustomPath,
      handleBrowseCodeFontFile,
    },
  };
}

export function useEnvironmentSettings() {
  const paths = usePaths();
  const fonts = useFonts();
  return { paths, fonts };
}
