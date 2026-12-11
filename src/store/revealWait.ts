import type { createStore } from 'jotai';
import { tabsAtom } from './atoms';
import { whenEditorReady } from './editorViewRegistry';
import type { TabState } from '../types';

/**
 * Waiting helpers shared by the "open a tab, then bring a location into view" flows
 * (`revealMatch.ts` for folder-search hits, `revealHeading.ts` for cross-file heading links).
 * Every helper takes an `isCurrent` predicate so a newer reveal can cancel an older one.
 */

export type Store = ReturnType<typeof createStore>;

/** How long to wait for the editor's first load. */
export const EDITOR_READY_TIMEOUT_MS = 10_000;
/** Longest wait for a big file's background (Phase 2) load. */
export const LOAD_WAIT_TIMEOUT_MS = 10 * 60_000;

export const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

export function findTab(store: Store, tabId: string): TabState | undefined {
  return store.get(tabsAtom).find((t) => t.id === tabId);
}

/** The target line is available in the Rope AND known to the editor (Phase 2 progress). */
export function lineCovered(tab: TabState, line: number): boolean {
  // `+ 1`: while loading, the last line of the Rope may be cut mid-line.
  return tab.fileInfo.is_fully_loaded || line + 1 < tab.fileInfo.total_lines;
}

/**
 * Resolves `true` once `predicate(tab)` holds for the tab, `false` when the tab is gone,
 * `isCurrent()` turns false, or the timeout elapses.
 */
export function waitForTab(
  store: Store,
  tabId: string,
  predicate: (tab: TabState) => boolean,
  isCurrent: () => boolean,
  timeoutMs: number = LOAD_WAIT_TIMEOUT_MS,
): Promise<boolean> {
  const first = findTab(store, tabId);
  if (!first) return Promise.resolve(false);
  if (predicate(first)) return Promise.resolve(true);

  return new Promise<boolean>((resolve) => {
    let timer = 0;
    const finish = (ok: boolean) => {
      window.clearTimeout(timer);
      unsubscribe();
      resolve(ok);
    };
    const check = () => {
      if (!isCurrent()) return finish(false);
      const tab = findTab(store, tabId);
      if (!tab) return finish(false);
      if (predicate(tab)) finish(true);
    };
    const unsubscribe = store.sub(tabsAtom, check);
    timer = window.setTimeout(() => finish(false), timeoutMs);
  });
}

/**
 * >4 MB files are opened in two phases and `tab.fileInfo.total_lines` only covers what is
 * loaded so far (the editor clamps jumps to it). Wait until the target line is covered.
 */
export function waitForLineCoverage(
  store: Store,
  tabId: string,
  line: number,
  isCurrent: () => boolean,
): Promise<boolean> {
  return waitForTab(store, tabId, (tab) => lineCovered(tab, line), isCurrent);
}

/** Waits for the background (Phase 2) load of the tab's file to finish. */
export function waitForFullLoad(
  store: Store,
  tabId: string,
  isCurrent: () => boolean,
): Promise<boolean> {
  return waitForTab(store, tabId, (tab) => tab.fileInfo.is_fully_loaded, isCurrent);
}

export type EditorReadyResult =
  | { status: 'ready'; bufferId: number }
  /** Superseded by a newer reveal, or the tab was closed. */
  | { status: 'aborted' }
  | { status: 'timeout' };

/**
 * Waits until the tab's editor finished its first load (it would overwrite a jump made earlier).
 *
 * `whenEditorReady` resolving `false` means timeout OR that the editor was torn down while we
 * waited. The teardown may be temporary (a just-opened tab's editor being re-created, e.g. React
 * StrictMode's dev double mount) or a buffer swap (re-open with another encoding), so keep
 * waiting for the tab's CURRENT buffer until the overall deadline.
 */
export async function waitEditorReadyForTab(
  store: Store,
  tabId: string,
  isCurrent: () => boolean,
): Promise<EditorReadyResult> {
  const tab0 = findTab(store, tabId);
  if (!tab0) return { status: 'aborted' };
  let bufferId = tab0.bufferId;

  const deadline = Date.now() + EDITOR_READY_TIMEOUT_MS;
  for (;;) {
    const remaining = deadline - Date.now();
    const ready = remaining > 0 && (await whenEditorReady(bufferId, remaining));
    if (!isCurrent()) return { status: 'aborted' };
    if (ready) return { status: 'ready', bufferId };
    const current = findTab(store, tabId);
    if (!current) return { status: 'aborted' }; // tab closed
    if (Date.now() >= deadline) return { status: 'timeout' };
    bufferId = current.bufferId;
  }
}
