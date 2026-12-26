import { createContext, useContext, useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { formatTime } from '../utils/helpers';

const ChatTimeZone = createContext<string | undefined>(undefined);
const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Keep memoized chat rows and open rewind dialogs on the same local time zone. */
export function ChatTimeProvider({ messageCount, children }: { messageCount: number; children: ReactNode }) {
  const [zone, setZone] = useState(localZone);
  useLayoutEffect(() => {
    setZone(localZone());
  }, [messageCount]);

  useEffect(() => {
    const refresh = () => {
      if (!document.hidden) setZone(localZone());
    };
    // Chromium has no time-zone change event. Check idle, visible windows too.
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);

  return <ChatTimeZone.Provider value={zone}>{children}</ChatTimeZone.Provider>;
}

export function ChatTimestamp({ timestamp, className, children }: {
  timestamp?: number | string;
  className?: string;
  children?: ReactNode;
}) {
  const timeZone = useContext(ChatTimeZone);
  if (timestamp == null) return null;
  const date = new Date(timestamp);
  const label = formatTime(date, timeZone);
  if (!label) return null;
  return (
    <time className={className} dateTime={date.toISOString()} title={date.toLocaleString(undefined, { timeZone })}>
      {label}{children}
    </time>
  );
}
