import { Prec } from '@codemirror/state';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { pasteFromClipboard } from '../components/editor/contextMenu/editCommands';

/**
 * WebKitGTK < 2.50 treats any clipboard containing an image MIME type (such as
 * `image/bmp` placed alongside `text/plain` by WPS Spreadsheets / LibreOffice Calc)
 * as `FileContentState::MayContainFilePaths`, causing `DataTransfer.getData('text/plain')`
 * to return an empty string (and stripping `'text/plain'` from `DataTransfer.types`)
 * during `paste` events.
 *
 * When that happens, fall back to the Tauri native clipboard plugin (`arboard`),
 * matching the editor context menu's Paste action. On Windows (WebView2) and
 * macOS (WKWebView) this returns an empty extension with zero runtime overhead.
 */
function needsWebKitGtkPasteWorkaround(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  return /Linux/i.test(ua) && /AppleWebKit/i.test(ua) && !/Chrom(?:e|ium)|Android/i.test(ua);
}

export function webkitGtkPasteWorkaround(): Extension {
  if (!needsWebKitGtkPasteWorkaround()) return [];

  // Use Prec.lowest so any future paste extensions (e.g. image paste) run first
  // and can handle/preventDefault the event without being blocked by this fallback.
  // Plugin handlers still run before CM6's built-in handlers.paste.
  return Prec.lowest(EditorView.domEventHandlers({
    paste(event: ClipboardEvent, view: EditorView) {
      if (view.state.readOnly) return false;

      const data = event.clipboardData;
      if (!data) return false;

      // Normal plain-text / URI paste: let CodeMirror's built-in handler run
      // synchronously so linewise paste, multi-cursor paste, etc. are untouched.
      // Note: do NOT gate on `data.types.includes('text/plain')`, because
      // WebKitGTK 2.4x also omits 'text/plain' from `types` under MayContainFilePaths.
      // Note: `text/html` is intentionally ignored—CM6's built-in paste handler
      // never consumes `text/html`, and WebKitGTK keeps it even when suppressing text/plain.
      if (data.getData('text/plain') || data.getData('text/uri-list')) {
        return false;
      }

      // WebKitGTK suppressed text/plain (e.g. clipboard also carries image/bmp)
      // or clipboard holds no text. Prevent CM from running an empty replaceSelection
      // and attempt native plain-text read via Tauri clipboard plugin.
      if (import.meta.env.DEV) {
        console.debug('[webkitGtkPasteWorkaround] text/plain blocked, falling back to Tauri clipboard');
      }
      event.preventDefault();
      pasteFromClipboard(view, false).catch((err) => {
        console.error('[webkitGtkPasteWorkaround] fallback paste failed:', err);
      });
      return true;
    },
  }));
}
