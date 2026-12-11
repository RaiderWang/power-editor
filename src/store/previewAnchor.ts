import { atom } from 'jotai';

/**
 * A heading the Markdown preview must scroll to once the document of `tabId` is rendered
 * (set when a cross-file link `[[note#Heading]]` / `[x](a.md#Heading)` is followed from inside
 * the preview). Consumed - or discarded when it can no longer apply - by
 * `usePendingPreviewAnchor`; a new object is written per click so repeated clicks re-trigger.
 */
export interface PendingPreviewAnchor {
  tabId: string;
  heading: string;
}

export const pendingPreviewAnchorAtom = atom<PendingPreviewAnchor | null>(null);
