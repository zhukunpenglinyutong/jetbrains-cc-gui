import { requestLocalImage } from '../../utils/requestLocalImage';

function localPath(src: string): string | null {
  // The webview origin is not the project's working directory. Let Java
  // interpret file URIs and decode marked's URL escaping once for bare paths.
  if (/^file:\/(?!\/[^/])/i.test(src)) return src;
  if (/^(?:[a-z][\w+.-]*:|[\\/]{2})/i.test(src) && !/^[a-z]:(?:[\\/]|%5c)/i.test(src)) return null;
  try {
    const path = decodeURIComponent(src.split(/[?#]/, 1)[0]);
    return /\.(?:png|jpe?g|gif|webp)$/i.test(path) && !/^[\\/]{2}|[\x00-\x1f]/.test(path) ? path : null;
  } catch {
    return null;
  }
}

// Keep a usable file link until the host supplies an image. Never put an
// unresolved path in a live img src or nest a link inside a linked image.
export function prepareLocalImages(doc: Document) {
  for (const img of doc.querySelectorAll<HTMLImageElement>('img[src]')) {
    const src = img.getAttribute('src')!.trim();
    const path = localPath(src);
    if (!path) continue;
    const placeholder = doc.createElement(img.closest('a') ? 'span' : 'a');
    if (placeholder.tagName === 'A') {
      placeholder.setAttribute('href', src);
      placeholder.dataset.linkify = 'file';
      placeholder.className = 'file-link';
    }
    placeholder.dataset.localImage = path;
    placeholder.textContent = img.alt || path.split(/[\\/]/).pop() || path;
    placeholder.title = img.title || path;
    img.replaceWith(placeholder);
  }
}

export function loadLocalImages(section: HTMLElement) {
  const cleanups: (() => void)[] = [];
  function load(placeholder: HTMLElement) {
    const path = placeholder.dataset.localImage;
    if (!path || !section.contains(placeholder)) return;
    cleanups.push(requestLocalImage(path, src => {
      if (!src || !section.contains(placeholder)) return;
      const image = document.createElement('img');
      image.alt = placeholder.textContent ?? '';
      image.title = placeholder.title;
      image.tabIndex = 0;
      image.onerror = () => image.replaceWith(placeholder);
      image.src = src;
      placeholder.replaceWith(image);
    }));
  }
  const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer?.unobserve(entry.target);
      load(entry.target as HTMLElement);
    }
  }, { rootMargin: '300px' });
  for (const placeholder of section.querySelectorAll<HTMLElement>('[data-local-image]')) {
    if (observer) observer.observe(placeholder);
    else load(placeholder);
  }
  return () => {
    observer?.disconnect();
    cleanups.forEach(cancel => cancel());
  };
}
