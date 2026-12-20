import { useCallback, useEffect, useRef, type MutableRefObject, type RefObject } from 'react';
import { registerFileAlias } from '../utils/fileReferences';
import { writeFileDraft } from '../utils/fileTagDraft';
import { setVirtualCursorPosition } from '../utils/virtualCursorUtils';
import type { CommandItem, FileItem, FileTagSpan, TriggerQuery } from '../types.js';
import { useCompletionDropdown } from './useCompletionDropdown.js';
import { useCompletionTriggerDetection } from './useCompletionTriggerDetection.js';
import { useInlineHistoryCompletion } from './useInlineHistoryCompletion.js';
import {
  agentProvider,
  agentToDropdownItem,
  codexCommandProvider,
  codexCommandToDropdownItem,
  commandToDropdownItem,
  dollarCommandProvider,
  dollarCommandToDropdownItem,
  fileReferenceProvider,
  fileToDropdownItem,
  ompCommandProvider,
  promptProvider,
  promptToDropdownItem,
  slashCommandProvider,
  type AgentItem,
  type PromptItem,
} from '../providers/index.js';
import {
  getCommandInsertionText,
  isCommandPlaceholder,
} from '../utils/commandCompletionUtils.js';
import { setCursorOffset } from '../utils/selectionUtils.js';
import { publishNativeCodexSkills, rememberNativeCodexSkill } from '../providers/dollarCommandProvider';
import { useCodexNativeCatalog } from '../../../hooks/useCodexNativeCatalog';

interface UseChatInputCompletionsCoordinatorOptions {
  editableRef: RefObject<HTMLDivElement | null>;
  sharedComposingRef: RefObject<boolean>;
  justRenderedTagRef: RefObject<boolean>;
  getTextContent: (resolveFiles?: boolean, spans?: FileTagSpan[]) => string;
  pathMappingRef: MutableRefObject<Map<string, string>>;
  setCursorAfterPath: (path: string | null) => void;
  closeAllCompletionsRef: MutableRefObject<() => void>;
  handleInputRef: MutableRefObject<() => void>;
  currentProvider: string;
  onAgentSelect?: (agent: { id: string; name: string; prompt?: string } | null) => void;
  onOpenAgentSettings?: () => void;
  onOpenPromptSettings?: () => void;
}

function nativeSlashCommandProvider(query: string, signal: AbortSignal): Promise<CommandItem[]> {
  // Other providers keep their own native command catalogs; the plugin's
  // Claude-only /btw entry must not be injected into their pickers.
  return slashCommandProvider(query, signal, undefined, false);
}

function replaceTextAndSync(
  editableRef: RefObject<HTMLDivElement | null>,
  text: string,
  replacement: string,
  query: TriggerQuery,
  replaceText: (input: string, replacementText: string, currentQuery: TriggerQuery) => string,
  handleInput: () => void
) {
  if (!editableRef.current) return;
  const newText = replaceText(text, replacement, query);
  editableRef.current.innerText = newText;
  const cursorPos = query.start + replacement.length;
  setCursorOffset(editableRef.current, cursorPos);
  handleInput();
}

export function useChatInputCompletionsCoordinator({
  editableRef,
  sharedComposingRef,
  justRenderedTagRef,
  getTextContent,
  pathMappingRef,
  setCursorAfterPath,
  closeAllCompletionsRef,
  handleInputRef,
  currentProvider,
  onAgentSelect,
  onOpenAgentSettings,
  onOpenPromptSettings,
}: UseChatInputCompletionsCoordinatorOptions) {
  const renderFileTagsRef = useRef<() => void>(() => {});
  const isCodexProvider = currentProvider === 'codex';
  const nativeSkills = useCodexNativeCatalog(currentProvider, '', isCodexProvider, 'skills');
  useEffect(() => {
    // Keep the provider in loading state until the native catalog has actually
    // answered. Publishing an empty loading snapshot marks it as success and
    // makes the picker show "no results" before the first RPC completes.
    // hasPendingRequests covers the activation commit where `loading` still
    // holds the stale render value while refresh() is already in flight.
    if (isCodexProvider && !nativeSkills.loading && !nativeSkills.hasPendingRequests()) {
      // A partial catalog error (one unreadable SKILL.md, a stale skill under
      // another cwd) must not wipe the whole `$` inventory, so publish whatever
      // the runtime did return. A failed read that produced no rows proves
      // nothing: publishing it would both erase every skill and mark the native
      // catalog authoritative, which permanently discards the backend-scanned
      // list. Keep that fallback until the runtime answers with real data.
      if (!nativeSkills.error || nativeSkills.skills.length > 0) {
        publishNativeCodexSkills(nativeSkills.skills);
      }
    }
  }, [isCodexProvider, nativeSkills.error, nativeSkills.loading, nativeSkills.skills, nativeSkills.hasPendingRequests]);
  const defaultCommandProvider = currentProvider === 'omp'
    ? ompCommandProvider
    : currentProvider === 'claude'
      ? slashCommandProvider
      : nativeSlashCommandProvider;
  const commandProvider = isCodexProvider ? codexCommandProvider : defaultCommandProvider;
  const commandItemConverter = isCodexProvider ? codexCommandToDropdownItem : commandToDropdownItem;
  const dollarProvider = isCodexProvider ? codexCommandProvider : dollarCommandProvider;
  const dollarItemConverter = isCodexProvider ? codexCommandToDropdownItem : dollarCommandToDropdownItem;

  const fileCompletion = useCompletionDropdown<FileItem>({
    trigger: '@',
    provider: fileReferenceProvider,
    toDropdownItem: fileToDropdownItem,
    onSelect: (file, query) => {
      if (!editableRef.current || !query) return;

      const spans: FileTagSpan[] = [];
      const text = getTextContent(false, spans);
      const path = file.absolutePath || file.path;
      const replacement = file.type === 'directory' ? `@${path}` : `@${path} `;
      const newText = fileCompletion.replaceText(text, replacement, query);

      if (file.absolutePath) {
        registerFileAlias(pathMappingRef.current, file.name, file.absolutePath);
        registerFileAlias(pathMappingRef.current, file.path, file.absolutePath);
        pathMappingRef.current.set(file.absolutePath, file.absolutePath);
      }

      const delta = newText.length - text.length;
      const retained = spans.filter(span => span.offset >= query.end
        || span.offset + 1 + span.displayPath.length <= query.start);
      writeFileDraft(editableRef.current, newText, retained.map(span =>
        span.offset < query.end ? span : { ...span, offset: span.offset + delta }));
      setVirtualCursorPosition(editableRef.current, query.start + replacement.length);
      handleInputRef.current();
      setCursorAfterPath(path);

      setTimeout(() => {
        renderFileTagsRef.current();
      }, 0);
    },
  });

  const commandCompletion = useCompletionDropdown<CommandItem>({
    trigger: '/',
    provider: commandProvider,
    toDropdownItem: commandItemConverter,
    onSelect: (command, query) => {
      if (!editableRef.current || !query || isCommandPlaceholder(command)) return;
      if (isCodexProvider) rememberNativeCodexSkill(command);
      replaceTextAndSync(
        editableRef,
        getTextContent(),
        isCodexProvider ? getCommandInsertionText(command) : `${command.label} `,
        query,
        commandCompletion.replaceText,
        () => handleInputRef.current()
      );
    },
  });

  const agentCompletion = useCompletionDropdown<AgentItem>({
    trigger: '#',
    provider: agentProvider,
    toDropdownItem: agentToDropdownItem,
    onSelect: (agent, query) => {
      if (
        agent.id === '__loading__' ||
        agent.id === '__empty__' ||
        agent.id === '__empty_state__'
      ) {
        return;
      }

      if (agent.id === '__create_new__') {
        onOpenAgentSettings?.();
      } else {
        onAgentSelect?.({ id: agent.id, name: agent.name, prompt: agent.prompt });
      }

      if (!editableRef.current || !query) return;
      const newText = agentCompletion.replaceText(getTextContent(), '', query);
      editableRef.current.innerText = newText;
      setCursorOffset(editableRef.current, query.start);
      handleInputRef.current();
    },
  });

  const promptDataProvider = useCallback(
    (query: string, signal: AbortSignal) => promptProvider(query, signal, currentProvider),
    [currentProvider],
  );

  const promptCompletion = useCompletionDropdown<PromptItem>({
    trigger: '!',
    provider: promptDataProvider,
    toDropdownItem: promptToDropdownItem,
    onSelect: (prompt, query) => {
      if (
        prompt.id === '__loading__' ||
        prompt.id === '__empty__' ||
        prompt.id === '__empty_state__'
      ) {
        return;
      }

      if (prompt.id === '__create_new__') {
        onOpenPromptSettings?.();
        if (!editableRef.current || !query) return;
        const newText = promptCompletion.replaceText(getTextContent(), '', query);
        editableRef.current.innerText = newText;
        setCursorOffset(editableRef.current, query.start);
        handleInputRef.current();
        return;
      }

      if (!editableRef.current || !query) return;
      replaceTextAndSync(
        editableRef,
        getTextContent(),
        prompt.content,
        query,
        promptCompletion.replaceText,
        () => handleInputRef.current()
      );
    },
  });

  const dollarCommandCompletion = useCompletionDropdown<CommandItem>({
    trigger: '$',
    provider: dollarProvider,
    toDropdownItem: dollarItemConverter,
    onSelect: (skill, query) => {
      if (!editableRef.current || !query || isCommandPlaceholder(skill)) return;
      if (isCodexProvider) rememberNativeCodexSkill(skill);
      replaceTextAndSync(
        editableRef,
        getTextContent(),
        isCodexProvider ? getCommandInsertionText(skill) : `${skill.label} `,
        query,
        dollarCommandCompletion.replaceText,
        () => handleInputRef.current()
      );
    },
  });

  const closeAllCompletions = useCallback(() => {
    fileCompletion.close();
    commandCompletion.close();
    agentCompletion.close();
    promptCompletion.close();
    dollarCommandCompletion.close();
  }, [fileCompletion, commandCompletion, agentCompletion, promptCompletion, dollarCommandCompletion]);

  useEffect(() => {
    closeAllCompletionsRef.current = closeAllCompletions;
  }, [closeAllCompletions, closeAllCompletionsRef]);

  const inlineCompletion = useInlineHistoryCompletion({
    debounceMs: 100,
    minQueryLength: 2,
  });

  const { debouncedDetectCompletion } = useCompletionTriggerDetection({
    editableRef,
    sharedComposingRef,
    justRenderedTagRef,
    getTextContent,
    fileCompletion,
    commandCompletion,
    agentCompletion,
    promptCompletion,
    dollarCommandCompletion,
    isDollarTriggerEnabled: currentProvider === 'codex',
  });

  // Note: completion objects are fresh object literals each render (NOT stable
  // references). Reading .isOpen at call time is still correct because this
  // callback is recreated per render and handleInputRef always holds the latest.
  const syncInlineCompletion = useCallback((text: string) => {
    const isOtherCompletionOpen =
      fileCompletion.isOpen ||
      commandCompletion.isOpen ||
      agentCompletion.isOpen ||
      promptCompletion.isOpen ||
      dollarCommandCompletion.isOpen;

    if (!isOtherCompletionOpen) {
      inlineCompletion.updateQuery(text);
    } else {
      inlineCompletion.clear();
    }
  }, [
    fileCompletion,
    commandCompletion,
    agentCompletion,
    promptCompletion,
    dollarCommandCompletion,
    inlineCompletion,
  ]);

  const setRenderFileTags = useCallback((renderFileTags: () => void) => {
    renderFileTagsRef.current = renderFileTags;
  }, []);

  return {
    fileCompletion,
    commandCompletion,
    agentCompletion,
    promptCompletion,
    dollarCommandCompletion,
    inlineCompletion,
    closeAllCompletions,
    debouncedDetectCompletion,
    syncInlineCompletion,
    setRenderFileTags,
  };
}
