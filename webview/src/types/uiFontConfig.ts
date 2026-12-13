/**
 * Effective font configuration resolved by the Java backend.
 * Shared across global.d.ts, main.tsx, and settings hooks.
 */
export interface ResolvedFontConfig {
  mode: 'followEditor' | 'customFile';
  effectiveMode: 'followEditor' | 'customFile';
  customFontPath?: string;
  fontFamily: string;
  displayName?: string;
  fontSize: number;
  lineSpacing: number;
  fallbackFonts?: string[];
  fontUrl?: string;
  fontBase64?: string;
  fontFormat?: 'truetype' | 'opentype';
  warningCode?: 'fontUnavailable';
  warning?: string;
}

export interface UiFontConfig extends ResolvedFontConfig {
  // Null means no backend preference yet; undefined also supports older backends.
  fontSizeLevel?: number | null;
  // Echoed only for explicit scale saves so older acknowledgements cannot retire newer choices.
  fontSizeRequestId?: string;
  // Conversation-area zoom (0.5-2) driven by Ctrl+wheel; null means no backend preference yet.
  chatZoom?: number | null;
  chatZoomRequestId?: string;
}

export interface CodeFontConfig extends ResolvedFontConfig {}
