let hideTimer: number | null = null;
let element: HTMLDivElement | null = null;

function ensureElement(): HTMLDivElement | null {
  if (element) return element;
  if (!document.body) return null;
  element = document.createElement('div');
  element.setAttribute('role', 'status');
  // Body-level so neither the whole-app zoom nor the conversation zoom rescales it.
  element.style.cssText = [
    'position:fixed',
    'top:76px',
    'left:50%',
    'transform:translateX(-50%)',
    'padding:4px 12px',
    'border-radius:999px',
    'border:1px solid var(--border-secondary)',
    'background:var(--bg-elevated)',
    'color:var(--text-primary)',
    'box-shadow:var(--shadow-sm)',
    'font:12px var(--cc-gui-ui-font-family, system-ui, sans-serif)',
    'pointer-events:none',
    'z-index:2147483645',
    'opacity:0',
    'transition:opacity 0.2s',
  ].join(';');
  document.body.appendChild(element);
  return element;
}

/**
 * Briefly shows the conversation zoom level, like the browser's zoom bubble. The
 * conversation area can be empty (new session), so this is the gesture's visible feedback.
 */
export function showChatZoomIndicator(zoom: number, durationMs = 1200): void {
  const target = ensureElement();
  if (!target) return;
  target.textContent = `${Math.round(zoom * 100)}%`;
  if (hideTimer !== null) {
    window.clearTimeout(hideTimer);
    hideTimer = null;
  }
  // Setting the same value again is a no-op, so a step during the fade-out just restores it.
  target.style.opacity = '1';
  hideTimer = window.setTimeout(() => {
    hideTimer = null;
    target.style.opacity = '0';
  }, durationMs);
}
