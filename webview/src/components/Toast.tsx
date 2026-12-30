import React, { useEffect, useLayoutEffect, useState } from 'react';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastMessage {
  id: string;
  message: string;
  type?: 'info' | 'success' | 'warning' | 'error';
  action?: ToastAction;
  gate?: ToastGate;
}

/** A one-shot notice may hold a cross-tab lock until its first visible frame. */
export type ToastGate = (show: () => Promise<boolean>, signal: AbortSignal) => Promise<boolean>;
export type AddToast = (message: string, type?: ToastMessage['type'], action?: ToastAction, gate?: ToastGate) => void;

interface ToastProps {
  message: ToastMessage;
  onDismiss: (id: string) => void;
  duration?: number;
}

const Toast: React.FC<ToastProps> = ({ message, onDismiss, duration = 1000 }) => {
  const [isExiting, setIsExiting] = useState(false);

  useEffect(() => {
    let dismissTimer: number | undefined;
    const exitTimer = window.setTimeout(() => {
      setIsExiting(true);
      dismissTimer = window.setTimeout(() => onDismiss(message.id), 300); // Wait for exit animation
    }, duration);

    return () => {
      clearTimeout(exitTimer);
      clearTimeout(dismissTimer);
    };
  }, [message.id, duration, onDismiss]);

  return (
    <div className={`toast toast-${message.type || 'info'} ${isExiting ? 'toast-exit' : ''}`}>
      <div className="toast-content">
        <span className="toast-message">{message.message}</span>
        {message.action && (
          <button
            className="toast-action"
            onClick={() => {
              message.action?.onClick();
              setIsExiting(true);
              setTimeout(() => onDismiss(message.id), 300);
            }}
          >
            {message.action.label}
          </button>
        )}
        <button
          className="toast-close"
          aria-label="Dismiss"
          onClick={() => {
            setIsExiting(true);
            setTimeout(() => onDismiss(message.id), 300);
          }}
        >
          <span className="codicon codicon-close" />
        </button>
      </div>
    </div>
  );
};

/** A queued toast can be cleared before it ever mounts. Only mounted, visible pages compete. */
function GatedToast({ gate, ...props }: ToastProps & { gate: ToastGate }) {
  const { message: { id }, onDismiss } = props;
  const [confirm, setConfirm] = useState<((visible: boolean) => void) | null>(null);

  useLayoutEffect(() => {
    let attempt: AbortController | undefined;
    const syncVisibility = () => {
      if (document.hidden) {
        // Frames can stop in a background page. Give another page the lock immediately.
        attempt?.abort();
        attempt = undefined;
        setConfirm(null);
        return;
      }
      if (attempt) return;
      attempt = new AbortController();
      const { signal } = attempt;
      const show = () => new Promise<boolean>(resolve => {
        if (signal.aborted || document.hidden) return resolve(false);
        signal.addEventListener('abort', () => resolve(false), { once: true });
        setConfirm(() => resolve);
      });
      const finish = (shown: boolean) => {
        if (signal.aborted) return;
        document.removeEventListener('visibilitychange', syncVisibility);
        if (!shown) onDismiss(id);
      };
      void gate(show, signal).then(finish, () => finish(false));
    };
    document.addEventListener('visibilitychange', syncVisibility);
    syncVisibility();
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility);
      attempt?.abort();
    };
  }, [gate, id, onDismiss]);

  useLayoutEffect(() => {
    if (!confirm) return;
    // The first frame starts the entrance animation at zero opacity. Allow a paint before recording.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => confirm(!document.hidden));
    });
    return () => cancelAnimationFrame(frame);
  }, [confirm]);

  return confirm ? <Toast {...props} /> : null;
}

interface ToastContainerProps {
  messages: ToastMessage[];
  onDismiss: (id: string) => void;
}

// Toast display duration constants (milliseconds)
const TOAST_DURATION = {
  error: 5000,   // Error messages display for 5 seconds
  warning: 3000, // Warning messages display for 3 seconds
  default: 2000, // Other messages display for 2 seconds
} as const;

// Set different display durations based on message type
const getDuration = (type?: ToastMessage['type']) => {
  switch (type) {
    case 'error':
      return TOAST_DURATION.error;
    case 'warning':
      return TOAST_DURATION.warning;
    default:
      return TOAST_DURATION.default;
  }
};

export const ToastContainer: React.FC<ToastContainerProps> = ({ messages, onDismiss }) => {
  return (
    <div className="toast-container">
      {messages.map(message => {
        const props = { message, onDismiss, duration: getDuration(message.type) };
        return message.gate
          ? <GatedToast key={message.id} gate={message.gate} {...props} />
          : <Toast key={message.id} {...props} />;
      })}
    </div>
  );
};

