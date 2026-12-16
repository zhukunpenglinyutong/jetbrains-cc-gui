/**
 * Trigger file download (via backend save)
 */
export function downloadJSON(content: string, filename: string): void {
  // Save file via backend, showing file chooser dialog
  const payload = JSON.stringify({
    content: content,
    filename: filename.endsWith('.json') ? filename : `${filename}.json`
  });

  if (window.sendToJava) {
    window.sendToJava(`save_json:${payload}`);
  } else {
    console.error('[Frontend] sendToJava not available, falling back to browser download');
    // Fallback: use browser download
    fallbackBrowserDownload(content, filename);
  }
}

/**
 * Fallback: direct browser download
 */
function fallbackBrowserDownload(content: string, filename: string): void {
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename.endsWith('.json') ? filename : `${filename}.json`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
