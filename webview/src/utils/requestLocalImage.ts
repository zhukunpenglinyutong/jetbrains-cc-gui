import { sendBridgeEvent } from './bridge';

interface ImageReply {
  requestId: string;
  src?: string;
}

export function requestLocalImage(path: string, onResult: (src: string | null) => void): () => void {
  const requestId = crypto.randomUUID();
  const receive = (event: Event) => {
    const reply = (event as CustomEvent<ImageReply>).detail;
    if (reply?.requestId !== requestId) return;
    finish(typeof reply.src === 'string' && /^data:image\/(png|jpeg|gif|webp);base64,/.test(reply.src) ? reply.src : null);
  };
  const timer = window.setTimeout(() => finish(null), 10000);
  function cleanup() {
    window.clearTimeout(timer);
    window.removeEventListener('java-local-image-preview', receive);
  }
  function finish(value: string | null) {
    cleanup();
    onResult(value);
  }
  window.addEventListener('java-local-image-preview', receive);
  if (!sendBridgeEvent('preview_local_image', JSON.stringify({ requestId, path }))) finish(null);
  return cleanup;
}
