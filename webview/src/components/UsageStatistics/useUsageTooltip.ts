import { useEffect, useId, useRef } from 'react';
import type { Report } from './data';

// Position inside the active surface. A modal dialog sits above the rest of the Webview,
// and IDE font scaling changes the ratio between client coordinates and CSS pixels.
function position(tip: HTMLElement, target: Element, host: HTMLElement) {
  const box = host.getBoundingClientRect();
  const rect = target.getBoundingClientRect();
  const scale = box.width / host.offsetWidth || 1;
  const x = (rect.left + rect.width / 2 - box.left) / scale - host.clientLeft;
  const top = (rect.top - box.top) / scale - host.clientTop;
  const bottom = top + rect.height / scale;
  const above = top - tip.offsetHeight - 7;
  const clamp = (v: number, max: number) => Math.max(4, Math.min(v, max - 4));
  tip.style.left =
    host.scrollLeft + clamp(x - tip.offsetWidth / 2, host.clientWidth - tip.offsetWidth) + 'px';
  tip.style.top =
    host.scrollTop + clamp(above >= 4 ? above : bottom + 7, host.clientHeight - tip.offsetHeight) + 'px';
}

// One delegated tooltip for the chart cells, toolbar portal and detail dialog.
export function useUsageTooltip(toolbar: HTMLElement | null, report: Report | undefined) {
  const root = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (!root.current) return;
    const panel = root.current;
    const tip = document.createElement('div');
    tip.className = 'usageTip';
    tip.id = id;
    tip.setAttribute('role', 'tooltip');
    let active: Element | null = null;
    let scrollTop = 0;
    function hide() {
      if (active?.getAttribute('aria-describedby') === id) active.removeAttribute('aria-describedby');
      active = null;
      tip.remove();
    }
    function show(e: Event) {
      if (!(e.target instanceof Element) || active?.contains(e.target)) return;
      if (e instanceof PointerEvent && (e.pointerType === 'touch' || e.buttons)) return;
      const el =
        e.target.closest('[data-tip]') ?? e.target.closest('button[aria-label],[role=button][aria-label]');
      if (!el || el.matches(':disabled')) {
        if (active) hide();
        return;
      }
      const text = el.getAttribute('data-tip') ?? el.getAttribute('aria-label');
      if (!text) return;
      hide();
      active = el;
      tip.textContent = text;
      for (const item of el.querySelectorAll<HTMLElement>('[data-series]')) {
        const row = document.createElement('div');
        const dot = document.createElement('i');
        dot.style.background = item.style.background;
        const value = document.createElement('b');
        value.textContent = item.dataset.value ?? '';
        row.append(dot, item.dataset.series ?? '', value);
        tip.append(row);
      }
      if (text !== el.getAttribute('aria-label') && !el.hasAttribute('aria-describedby')) {
        el.setAttribute('aria-describedby', id);
      }
      const host = el.closest('dialog') ?? panel;
      scrollTop = el.closest('.viewport,dialog')?.scrollTop ?? 0;
      host.append(tip);
      position(tip, el, host);
    }
    function leave(e: PointerEvent) {
      if (!(e.relatedTarget instanceof Node) || !active?.contains(e.relatedTarget)) hide();
    }
    function scroll(e: Event) {
      // A pending scroll event can arrive after the pointer entered the new cell.
      if (active && e.target instanceof Element && e.target.scrollTop !== scrollTop) hide();
    }
    const controller = new AbortController();
    const { signal } = controller;
    for (const surface of [panel, toolbar?.parentElement]) {
      if (!surface) continue;
      // Scrolling can generate pointerover for a new cell under a stationary cursor.
      surface.addEventListener('pointermove', show, { signal });
      surface.addEventListener('pointerout', leave, { signal });
      surface.addEventListener('focusin', show, { signal });
      surface.addEventListener('scroll', scroll, { capture: true, signal });
      for (const event of ['focusout', 'click', 'keydown', 'cancel', 'close']) {
        surface.addEventListener(event, hide, { capture: true, signal });
      }
    }
    window.addEventListener('blur', hide, { signal });
    window.addEventListener('resize', hide, { signal });
    return () => {
      controller.abort();
      hide();
    };
  }, [toolbar, id, report]);
  return root;
}
