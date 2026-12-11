import { useCallback, useEffect, useRef } from 'react';
import { useSetAtom, useStore } from 'jotai';
import { open as openUrl } from '@tauri-apps/plugin-shell';
import { useFile } from './useFile';
import { useTranslation } from '../i18n';
import { resolveNoteLinks } from '../store/tauriCommands';
import { showToastAtom } from '../store/toastAtoms';
import { pendingPreviewAnchorAtom } from '../store/previewAnchor';
import { MARKDOWN_PREVIEW_MAX_BYTES } from '../store/previewAtoms';
import { revealHeadingInEditor } from '../store/revealHeading';
import { isMarkdownLanguage } from '../extensions/builtinLanguages';
import type { LinkTarget } from '../utils/linkTarget';
import type { TabState } from '../types';

export interface OpenLinkOptions {
  /** Path of the document the link lives in (`null` for a never-saved buffer). */
  docPath: string | null;
  /**
   * The click happened inside the Markdown preview: keep the preview pane open when the target
   * is a Markdown file (otherwise `usePreviewTabSync` would close it on tab switch).
   */
  fromPreview?: boolean;
}

/**
 * Unified link opening shared by the preview (click) and the editor (Ctrl+click):
 * - external URLs -> OS default handler
 * - notes / relative files -> resolved by Rust, then opened inside Power Editor; a `#heading`
 *   part positions the target (preview scroll when clicked in the preview, editor jump otherwise)
 * Same-document `anchor` links are the caller's job (they need the preview DOM / CM view).
 * Failures surface as a non-blocking toast.
 */
export function useOpenLink() {
  const { openFile } = useFile();
  const store = useStore();
  const showToast = useSetAtom(showToastAtom);
  const t = useTranslation();
  // `t` changes every render; keep the latest in a ref instead of a callback dependency.
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  return useCallback(
    async (link: LinkTarget, options: OpenLinkOptions): Promise<void> => {
      if (link.kind === 'external') {
        try {
          await openUrl(link.url);
        } catch (err) {
          console.error('[link] Failed to open external URL:', link.url, err);
          showToast(tRef.current('link.openFailed', { target: link.url }));
        }
        return;
      }
      if (link.kind !== 'note') return;

      if (!options.docPath) {
        showToast(tRef.current('link.saveFirst'));
        return;
      }

      // A new link supersedes any anchor still waiting for a previous preview click.
      store.set(pendingPreviewAnchorAtom, null);

      let tab: TabState | undefined;
      try {
        const [resolved] = await resolveNoteLinks(options.docPath, [link.target]);
        if (!resolved) {
          showToast(tRef.current('link.notFound', { target: link.target }));
          return;
        }
        tab = await openFile(resolved, { keepPreview: options.fromPreview === true });
      } catch (err) {
        console.error('[link] Failed to open note link:', link.target, err);
        showToast(tRef.current('link.openFailed', { target: link.target }));
        return;
      }

      // `undefined`: the user cancelled (large / binary file prompt). Otherwise the file is open
      // from here on, so anchor problems must not be reported as "cannot open link".
      if (!tab || !link.heading) return;
      const { heading } = link;
      const anchorMissing = () => showToast(tRef.current('link.anchorNotFound', { heading }));
      await followHeading(store, tab, heading, options.fromPreview === true, anchorMissing);
    },
    [openFile, showToast, store],
  );
}

/**
 * Positions the freshly opened `tab` at `heading`. Anchors only mean something in Markdown; other
 * file types are just opened.
 */
async function followHeading(
  store: ReturnType<typeof useStore>,
  tab: TabState,
  heading: string,
  fromPreview: boolean,
  anchorMissing: () => void,
): Promise<void> {
  if (!isMarkdownLanguage(tab.language)) return;

  // The preview scrolls itself once the target is rendered; it cannot show documents above the
  // size limit (they stay in `too_large`), so those fall back to jumping the editor.
  if (fromPreview && tab.fileInfo.total_bytes <= MARKDOWN_PREVIEW_MAX_BYTES) {
    store.set(pendingPreviewAnchorAtom, { tabId: tab.id, heading });
    return;
  }

  try {
    const outcome = await revealHeadingInEditor(store, tab.id, heading);
    if (outcome === 'not_found') anchorMissing();
  } catch (err) {
    console.error('[link] Failed to jump to heading:', heading, err);
  }
}
