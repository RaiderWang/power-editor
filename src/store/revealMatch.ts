import { searchOpenAtom } from './atoms';
import {
  clearSearchHighlights,
  focusEditor,
  hasUnsyncedEdits,
  highlightSearchMatches,
  jumpToLine,
} from './editorViewRegistry';
import { findTab, nextFrame, waitEditorReadyForTab, waitForLineCoverage } from './revealWait';
import type { Store } from './revealWait';
import type { LineHit } from '../types/workspaceSearch';

export type RevealOutcome = 'exact' | 'approximate' | 'failed';

/** Buffer whose editor currently shows highlights created by `revealMatchInBuffer`. */
let revealedBufferId: number | null = null;
/** Only the newest reveal may finish; an older, still-waiting one gives up. */
let revealToken = 0;

/**
 * Removes the match highlight left by the last reveal. Skipped while the in-file find
 * panel (Ctrl+F) is open: it owns the highlights then.
 */
export function clearRevealedHighlight(findPanelOpen: boolean): void {
  const id = revealedBufferId;
  if (id === null || findPanelOpen) return;
  revealedBufferId = null;
  clearSearchHighlights(id);
}

export interface RevealRequest {
  store: Store;
  tabId: string;
  hit: LineHit;
  /** Encoding the search scanner used to compute `hit.from/to`. */
  encoding: string;
  /** Non-blocking user notification (toast). */
  notify: (message: string) => void;
  /** Localised messages. */
  messages: { approximate: string; loadFailed: string };
}

/**
 * Brings a folder-search hit into view in the (already opened) tab and puts the caret on it.
 *
 * Exact: the disk offsets are Rope coordinates, so highlight + select the match.
 * Approximate (line only): the buffer was edited/re-encoded since, offsets may be stale.
 */
export async function revealMatchInBuffer(req: RevealRequest): Promise<RevealOutcome> {
  const { store, tabId, hit, encoding, notify, messages } = req;
  const token = ++revealToken;

  const isCurrent = () => token === revealToken;

  // 1. The editor must have finished its first load (it would overwrite our jump).
  //    Aborted (superseded / tab closed): nothing to tell the user.
  const ready = await waitEditorReadyForTab(store, tabId, isCurrent);
  if (ready.status === 'aborted') return 'failed';
  if (ready.status === 'timeout') {
    notify(messages.loadFailed);
    return 'failed';
  }
  const bufferId = ready.bufferId;

  // 2. Large files: wait for the background load to cover the target line.
  if (!(await waitForLineCoverage(store, tabId, hit.line, isCurrent))) return 'failed';
  // Let the editor's effect sync its total line count from the tab first.
  await nextFrame();
  await nextFrame();
  if (token !== revealToken) return 'failed';

  const tab = findTab(store, tabId);
  if (!tab) return 'failed';

  // 3. Disk offsets are only valid for an unmodified buffer decoded the same way.
  const exact =
    !(tab.fileInfo.is_modified || hasUnsyncedEdits(bufferId)) && tab.fileInfo.encoding === encoding;

  let outcome: RevealOutcome;
  if (revealedBufferId !== null && revealedBufferId !== bufferId) {
    clearRevealedHighlight(store.get(searchOpenAtom));
  }
  if (exact) {
    await highlightSearchMatches(
      bufferId,
      [{ from: hit.from, to: hit.to, line: hit.line, column: 0, preview: hit.preview }],
      0,
      false,
      { selectCurrent: true },
    );
    revealedBufferId = bufferId;
    outcome = 'exact';
  } else {
    const jumped = await jumpToLine(bufferId, hit.line);
    if (!jumped) return 'failed';
    notify(messages.approximate);
    outcome = 'approximate';
  }

  focusEditor(bufferId, 'primary', { force: true });
  return outcome;
}
