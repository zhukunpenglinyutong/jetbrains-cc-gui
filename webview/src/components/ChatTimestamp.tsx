import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';

function timeFormats(timeZone?: string) {
  return {
    label: new Intl.DateTimeFormat(undefined, {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }),
    tooltip: new Intl.DateTimeFormat(undefined, {
      timeZone, year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    }),
  };
}

const ChatTimeFormats = createContext<ReturnType<typeof timeFormats> | null>(null);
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

  const formats = useMemo(() => timeFormats(zone), [zone]);
  return <ChatTimeFormats.Provider value={formats}>{children}</ChatTimeFormats.Provider>;
}

export function ChatTimestamp({ timestamp, className, children }: {
  timestamp?: number | string;
  className?: string;
  children?: ReactNode;
}) {
  const formats = useContext(ChatTimeFormats);
  if (timestamp == null) return null;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return null;
  const { label, tooltip } = formats ?? timeFormats();
  return (
    <time className={className} dateTime={date.toISOString()} title={tooltip.format(date)}>
      {label.format(date)}{children}
    </time>
  );
}
