import { useState, useCallback } from 'react';
import { sendToJava } from './settingsMessage';

function useSound() {
  const [soundNotificationEnabled, setSoundNotificationEnabled] = useState<boolean>(false);
  const [soundOnlyWhenUnfocused, setSoundOnlyWhenUnfocused] = useState<boolean>(false);
  const [selectedSound, setSelectedSound] = useState<string>('default');
  const [customSoundPath, setCustomSoundPath] = useState<string>('');

  const handleSoundNotificationEnabledChange = useCallback((enabled: boolean) => {
    setSoundNotificationEnabled(enabled);
    const payload = { enabled };
    sendToJava(`set_sound_notification_enabled:${JSON.stringify(payload)}`);
  }, []);

  const handleSoundOnlyWhenUnfocusedChange = useCallback((enabled: boolean) => {
    setSoundOnlyWhenUnfocused(enabled);
    const payload = { onlyWhenUnfocused: enabled };
    sendToJava(`set_sound_only_when_unfocused:${JSON.stringify(payload)}`);
  }, []);

  const handleSelectedSoundChange = useCallback((soundId: string) => {
    setSelectedSound(soundId);
    const payload = { soundId };
    sendToJava(`set_selected_sound:${JSON.stringify(payload)}`);
  }, []);

  const handleCustomSoundPathChange = useCallback((path: string) => {
    setCustomSoundPath(path);
  }, []);

  const handleSaveCustomSoundPath = useCallback(() => {
    const payload = { path: customSoundPath };
    sendToJava(`set_custom_sound_path:${JSON.stringify(payload)}`);
  }, [customSoundPath]);

  const handleTestSound = useCallback(() => {
    const payload = { soundId: selectedSound, path: customSoundPath };
    sendToJava(`test_sound:${JSON.stringify(payload)}`);
  }, [selectedSound, customSoundPath]);

  const handleBrowseSound = useCallback(() => {
    sendToJava('browse_sound_file:');
  }, []);

  return {
    state: {
      soundNotificationEnabled,
      setSoundNotificationEnabled,
      soundOnlyWhenUnfocused,
      setSoundOnlyWhenUnfocused,
      selectedSound,
      setSelectedSound,
      customSoundPath,
      setCustomSoundPath,
    },
    actions: {
      handleSoundNotificationEnabledChange,
      handleSoundOnlyWhenUnfocusedChange,
      handleSelectedSoundChange,
      handleCustomSoundPathChange,
      handleSaveCustomSoundPath,
      handleTestSound,
      handleBrowseSound,
    },
  };
}

export function useNotificationsSettings() {
  const sound = useSound();
  const [taskCompletionNotificationEnabled, setTaskCompletionNotificationEnabled] = useState<boolean>(false);
  const [askUserQuestionNotificationEnabled, setAskUserQuestionNotificationEnabled] = useState<boolean>(false);
  const [systemNotificationOnlyWhenUnfocused, setSystemNotificationOnlyWhenUnfocused] = useState<boolean>(false);
  const [askUserQuestionSoundNotificationEnabled, setAskUserQuestionSoundNotificationEnabled] = useState<boolean>(false);

  const handleTaskCompletionNotificationEnabledChange = useCallback((enabled: boolean) => {
    setTaskCompletionNotificationEnabled(enabled);
    const payload = { taskCompletionNotificationEnabled: enabled };
    sendToJava(`set_task_completion_notification_enabled:${JSON.stringify(payload)}`);
  }, []);

  const handleAskUserQuestionNotificationEnabledChange = useCallback((enabled: boolean) => {
    setAskUserQuestionNotificationEnabled(enabled);
    const payload = { askUserQuestionNotificationEnabled: enabled };
    sendToJava(`set_ask_user_question_notification_enabled:${JSON.stringify(payload)}`);
  }, []);

  const handleSystemNotificationOnlyWhenUnfocusedChange = useCallback((enabled: boolean) => {
    setSystemNotificationOnlyWhenUnfocused(enabled);
    const payload = { systemNotificationOnlyWhenUnfocused: enabled };
    sendToJava(`set_system_notification_only_when_unfocused:${JSON.stringify(payload)}`);
  }, []);

  const handleAskUserQuestionSoundNotificationEnabledChange = useCallback((enabled: boolean) => {
    setAskUserQuestionSoundNotificationEnabled(enabled);
    const payload = { askUserQuestionSoundNotificationEnabled: enabled };
    sendToJava(`set_ask_user_question_sound_notification_enabled:${JSON.stringify(payload)}`);
  }, []);

  return {
    sound,
    reminders: {
      taskCompletionNotificationEnabled,
      setTaskCompletionNotificationEnabled,
      handleTaskCompletionNotificationEnabledChange,
      askUserQuestionNotificationEnabled,
      setAskUserQuestionNotificationEnabled,
      handleAskUserQuestionNotificationEnabledChange,
    },
    delivery: {
      systemNotificationOnlyWhenUnfocused,
      setSystemNotificationOnlyWhenUnfocused,
      handleSystemNotificationOnlyWhenUnfocusedChange,
      askUserQuestionSoundNotificationEnabled,
      setAskUserQuestionSoundNotificationEnabled,
      handleAskUserQuestionSoundNotificationEnabledChange,
    },
  };
}
