import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { activeTabIdAtom, tabsAtom } from '../store/atoms';
import { pendingPreviewAnchorAtom } from '../store/previewAnchor';
import { isPreviewOpenAtom } from '../store/previewAtoms';
import { scrollPreviewToHeading } from '../preview/linkInterception';
import type { MarkdownSourceState } from './useMarkdownSource';

interface Options {
  /** The scrollable preview container. */
  contentRef: RefObject<HTMLElement | null>;
  /** From `useMarkdownSource`: `ready` guarantees the DOM shows `sourceTabId`'s document. */
  status: MarkdownSourceState['status'];
  sourceTabId: string | null;
  /** Called when the heading does not exist in the rendered document (incl. an empty one). */
  onMissing: (heading: string) => void;
}

/**
 * Scrolls the preview to the heading of a cross-file link once the target document is rendered
 * (see `pendingPreviewAnchorAtom`), and drops the request whenever it can no longer apply:
 * the preview cannot show the document (`too_large` / `not_markdown`), the user switched to
 * another tab, or the target tab was closed - otherwise coming back later would suddenly
 * scroll to a stale anchor.
 */
export function usePendingPreviewAnchor({ contentRef, status, sourceTabId, onMissing }: Options) {
  const store = useStore();
  const pending = useAtomValue(pendingPreviewAnchorAtom);

  const onMissingRef = useRef(onMissing);
  useEffect(() => {
    onMissingRef.current = onMissing;
  });

  // Consume. `status === 'ready'` plus a matching tab id means the DOM is the target document
  // (an empty document is `ready` too: its lookup fails and reports a missing heading).
  useEffect(() => {
    if (!pending || pending.tabId !== sourceTabId) return;
    if (status === 'ready') {
      store.set(pendingPreviewAnchorAtom, null);
      const el = contentRef.current;
      if (!el || !scrollPreviewToHeading(el, pending.heading, { behavior: 'instant' })) {
        onMissingRef.current(pending.heading);
      }
    } else if (status === 'too_large' || status === 'not_markdown') {
      store.set(pendingPreviewAnchorAtom, null);
    }
  }, [pending, status, sourceTabId, contentRef, store]);

  // Discard when the target tab is no longer the active one (or is gone), or when the preview was
  // closed while the target was still loading (its pane unmounts and can no longer consume the
  // request; reopening the preview later must not scroll to the stale anchor). Subscribing only
  // while a request is pending keeps the pane from re-rendering on every tab state change.
  useEffect(() => {
    if (!pending) return;
    const validate = () => {
      const stillValid =
        store.get(isPreviewOpenAtom) &&
        store.get(activeTabIdAtom) === pending.tabId &&
        store.get(tabsAtom).some((t) => t.id === pending.tabId);
      if (!stillValid) store.set(pendingPreviewAnchorAtom, null);
    };
    validate();
    const unsubs = [
      store.sub(activeTabIdAtom, validate),
      store.sub(tabsAtom, validate),
      store.sub(isPreviewOpenAtom, validate),
    ];
    return () => unsubs.forEach((unsub) => unsub());
  }, [pending, store]);
}
