import { AppDialogs } from './AppDialogs';
import type { AppDialogsProps } from './AppDialogs';

/**
 * Dialog mount points extracted from App.tsx: the image-preview portal root
 * plus all top-level dialogs (AppDialogs reads dialog state from DialogContext
 * and UIStateContext directly).
 */
export const AppDialogMounts = (dialogsProps: AppDialogsProps) => (
  <>
    <div id="image-preview-root" />
    <AppDialogs {...dialogsProps} />
  </>
);
