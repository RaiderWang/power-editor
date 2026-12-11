import { activeTabIdAtom } from './atoms';
import {
  focusEditor,
  hasUnsyncedEdits,
  jumpToLine,
  syncEditorToRust,
} from './editorViewRegistry';
import {
  findTab,
  nextFrame,
  waitEditorReadyForTab,
  waitForFullLoad,
  waitForLineCoverage,
} from './revealWait';
import type { Store } from './revealWait';
import { findHeadingLine } from './tauriCommands';

/**
 * - `found`: the editor jumped to the heading.
 * - `not_found`: the document has no such heading (tell the user).
 * - `aborted`: superseded by a newer reveal, the tab was closed or the editor never became
 *   ready (nothing to tell the user: the file itself is open).
 */
export type RevealHeadingOutcome = 'found' | 'not_found' | 'aborted';

/** Only the newest reveal may finish; an older, still-waiting one gives up. */
let revealToken = 0;

/**
 * Brings a Markdown heading of the (already opened) tab into view in its editor and puts the
 * caret on it. Cross-file link anchors (`[[note#Heading]]`, `[x](a.md#Heading)`) use this.
 *
 * The lookup runs on the full Rope in Rust (the editor only holds a window of the file) and the
 * jump goes through the normal sliding window, so a heading far below the first screen never
 * pulls the file into CodeMirror.
 */
export async function revealHeadingInEditor(
  store: Store,
  tabId: string,
  heading: string,
): Promise<RevealHeadingOutcome> {
  const token = ++revealToken;
  // Also gives up when the user moved to another tab meanwhile (long waits on a big file that is
  // still loading): no late "heading not found" toast, no focus stolen from the tab they are in.
  const isCurrent = () => token === revealToken && store.get(activeTabIdAtom) === tabId;

  // 1. The editor must have finished its first load (it would overwrite our jump).
  const ready = await waitEditorReadyForTab(store, tabId, isCurrent);
  if (ready.status === 'timeout') {
    console.error('[revealHeading] Editor did not become ready for tab', tabId);
  }
  if (ready.status !== 'ready') return 'aborted';
  let bufferId = ready.bufferId;

  // 2. Unsynced edits live only in the CM window; the Rope must see them for correct lines.
  if (hasUnsyncedEdits(bufferId)) {
    await syncEditorToRust(bufferId);
    if (!isCurrent()) return 'aborted';
  }

  // 3. Look the heading up on the full Rope. While the file is still loading only the loaded
  //    part is scanned, so a miss is retried once after the background load completes.
  //    The "fully loaded" state must be read BEFORE the lookup: the Rope may be cloned while still
  //    partial and Phase 2 can finish before the answer reaches us, so reading it afterwards
  //    would turn a miss on partial data into a false `not_found`. (A stale `false` is harmless:
  //    `waitForFullLoad` returns immediately and the retry just repeats the lookup.)
  const wasFullyLoaded = findTab(store, tabId)?.fileInfo.is_fully_loaded ?? false;
  let line = await findHeadingLine(bufferId, heading);
  if (!isCurrent()) return 'aborted';
  if (line === null) {
    if (wasFullyLoaded) return 'not_found';

    if (!(await waitForFullLoad(store, tabId, isCurrent))) return 'aborted';
    const loadedTab = findTab(store, tabId);
    if (!loadedTab) return 'aborted';
    bufferId = loadedTab.bufferId;
    line = await findHeadingLine(bufferId, heading);
    if (!isCurrent()) return 'aborted';
    if (line === null) return 'not_found';
  }

  // 4. The editor clamps jumps to its known line count, which follows `tab.fileInfo.total_lines`
  //    through a React effect: wait until it covers the target line, then let that effect run.
  if (!(await waitForLineCoverage(store, tabId, line, isCurrent))) return 'aborted';
  await nextFrame();
  await nextFrame();
  if (!isCurrent()) return 'aborted';

  const tab = findTab(store, tabId);
  if (!tab) return 'aborted';
  bufferId = tab.bufferId;

  const jumped = await jumpToLine(bufferId, line);
  if (!isCurrent() || !jumped) return 'aborted';

  focusEditor(bufferId, 'primary', { force: true });
  return 'found';
}
