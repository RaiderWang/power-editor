import React, { useEffect, useRef, useCallback, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { VirtualScrollbar } from './VirtualScrollbar';
import { EditorState, Compartment, Transaction } from '@codemirror/state';
import type { Extension } from '@codemirror/state';
import {
  EditorView,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
  dropCursor,
  keymap,
} from '@codemirror/view';
import type { ViewUpdate } from '@codemirror/view';
import { defaultKeymap, historyKeymap, history, indentWithTab, selectAll } from '@codemirror/commands';
import { foldGutter, indentOnInput, bracketMatching, syntaxHighlighting, defaultHighlightStyle } from '@codemirror/language';
import { oneDark } from '@codemirror/theme-one-dark';

import { columnModeExtension } from '../../extensions/columnMode';
import { chromiumImeAutocorrectWorkaround } from '../../extensions/chromiumImeAutocorrectWorkaround';
import { webkitGtkPasteWorkaround } from '../../extensions/webkitGtkPasteWorkaround';
import { smartEnterKey } from '../../extensions/smartEnter';
import { editorContextMenuExtension } from '../../extensions/editorContextMenu';
import { searchMatchField, searchHighlightTheme } from '../../extensions/searchHighlight';
import { buildWordfileLanguage } from '../../extensions/wordfileSyntax';
import { findBuiltinByExt } from '../../extensions/builtinLanguages';
import { useMarkdownLinkClick } from '../../hooks/useMarkdownLinkClick';
import { EditorContextMenu } from './contextMenu/EditorContextMenu';
import type { ContextMenuState } from './contextMenu/types';
import {
  editorPrefsAtom,
  columnModeAtom,
  languageDefsAtom,
  tabsAtom,
} from '../../store/atoms';
import { getLines, getFullText } from '../../store/tauriCommands';
import {
  registerEditorView,
  unregisterEditorView,
  markTextEdited,
  markCursorMoved,
  registerJumpToLine,
  unregisterJumpToLine,
  registerReloadWindow,
  unregisterReloadWindow,
  registerReloadFromStart,
  unregisterReloadFromStart,
  setWindowRange,
  hasUnsyncedEdits,
  syncEditorToRust,
  registerPeerSetter,
  unregisterPeerSetter,
  registerSecondaryEditorView,
  unregisterSecondaryEditorView,
  syncAnnotation,
  markEditorReady,
} from '../../store/editorViewRegistry';
import type { ReloadWindowOptions, JumpOptions } from '../../store/editorViewRegistry';
import { notifyEditorFocused } from '../../print/selectionHelper';
import { isSearchPanelFocused } from '../../store/searchPanelFocus';
import { virtualLoad } from '../../store/virtualLoadAnnotation';
import type { TabState } from '../../types';
import type { PaneId } from '../../store/splitAtoms';
import { useTranslation } from '../../i18n';
import { formatBytes } from '../../utils/formatBytes';
import { notifyDocChange, registerFullLoader, unregisterFullLoader } from '../../store/previewBridge';
import { undoEditOrReplace, redoEditOrReplace } from '../../store/replaceUndo';

// Compartments allow hot-swapping extensions without rebuilding the full state
const wrapComp = new Compartment();
const langComp = new Compartment();
const themeComp = new Compartment();
const columnComp = new Compartment();
const fontComp = new Compartment();
// Line-number offset compartment: reconfigured on window jumps so the gutter
// always shows the real file line number, not the CM-local line number.
const lineNumComp = new Compartment();
// History compartment: reconfigured (reset) after virtual-window jumps so that
// stale undo entries from the previous window don't corrupt the new content.
const historyComp = new Compartment();
const readOnlyComp = new Compartment();
const editableComp = new Compartment();

/**
 * Properly reset the CM undo/redo history to empty.
 *
 * `historyComp.reconfigure(history())` alone does NOT reset history because
 * `history()` returns the same module-level `historyField_` StateField singleton
 * every time. CM6 sees the identical field reference and calls `update()` (which
 * preserves the existing undo stack) instead of `create()` (which would start
 * with `HistoryState.empty`).
 *
 * The workaround is a two-step reconfigure:
 *   1. Remove the history extension → the StateField is dropped along with its state.
 *   2. Re-add it → CM6 calls `create()` → fresh empty history.
 *
 * Both dispatches are synchronous with no user interaction in between, so the
 * brief absence of the history plugin is invisible to the user.
 */
function resetEditorHistory(view: EditorView) {
  view.dispatch({ effects: historyComp.reconfigure([]) });
  view.dispatch({ effects: historyComp.reconfigure(history()) });
}

interface EditorProps {
  tab: TabState;
  onCursorChange: (line: number, col: number) => void;
  paneId?: PaneId;
  isActive?: boolean;
}

// Lines per IPC fetch; also the size of the initial viewport load.
const CHUNK_SIZE = 300;
// Files larger than this cannot be fully loaded into JS/CM for select-all.
const SELECT_ALL_MAX_BYTES = 50 * 1024 * 1024; // 50 MB
// Start prefetching the next chunk when the user scrolls within this many
// lines of the end of already-loaded content.
const PREFETCH_LINES = 80;

export const Editor: React.FC<EditorProps> = ({ tab, onCursorChange, paneId = 'primary', isActive }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  /** Reference to the other pane's EditorView (when split is active and same bufferId). */
  const peerViewRef = useRef<EditorView | null>(null);
  const prefs = useAtomValue(editorPrefsAtom);
  const columnMode = useAtomValue(columnModeAtom);
  const langDefs = useAtomValue(languageDefsAtom);
  const setTabs = useSetAtom(tabsAtom);
  const setTabsRef = useRef(setTabs);
  useEffect(() => { setTabsRef.current = setTabs; }, [setTabs]);
  const prevBufferIdRef = useRef<number>(-1);
  // Window range / jump bookkeeping in the registry belongs to the primary pane only
  // (a split's secondary pane has its own independent window).
  const isPrimaryPaneRef = useRef(paneId !== 'secondary');
  useEffect(() => { isPrimaryPaneRef.current = paneId !== 'secondary'; }, [paneId]);
  const loadingRef = useRef(false);
  // ── Virtual scrollbar state (0-1 fractions of the full file) ──
  const [vsbInfo, setVsbInfo] = useState({ top: 0, size: 1 });
  const vsbSizeRef = useRef(1);

  // ── Incremental-loading state ──────────────────────────────────
  // These refs are the source of truth for the virtual-window position.
  const activeBufferIdRef = useRef<number>(-1);
  // 0-based line in the file where the CM doc currently starts.
  const windowStartLineRef = useRef<number>(0);
  // UTF-8 byte offset in the full file where the CM doc starts.
  const windowStartByteOffsetRef = useRef<number>(0);
  // 0-based line in the file just after the last loaded line (absolute).
  const loadedEndLineRef = useRef<number>(0);
  const totalLinesRef = useRef<number>(0);    // total lines in the Rust Rope
  const isAppendingRef = useRef<boolean>(false);
  // ── Refs for select-all gate (synced from tab.fileInfo) ──
  const fileTotalBytesRef = useRef<number>(0);
  const isFullyLoadedRef = useRef<boolean>(true);
  const t = useTranslation();
  const tRef = useRef(t);
  useEffect(() => { tRef.current = t; }, [t]);

  // ── Context menu state ─────────────────────────────────────────
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const selectAllRef = useRef<(view: EditorView) => boolean>(() => false);
  const handleSelectAll = useCallback(() => {
    const view = viewRef.current;
    if (!view) return;
    const handled = selectAllRef.current(view);
    if (!handled) {
      selectAll(view);
    }
  }, []);

  // ── Update virtual-scrollbar thumb position and size ─────────────
  // Called whenever the CM viewport changes or the virtual window shifts.
  // All values are 0-1 fractions relative to the full file.
  //
  // `overrideTopLine` bypasses the scrollTop-based calculation: use it right
  // after a jumpToWindow so the thumb lands exactly at the seeked line even
  // before CM finishes its async scroll animation.
  const updateScrollbar = useCallback((view: EditorView, overrideTopLine?: number) => {
    const totalLines = totalLinesRef.current;
    if (totalLines === 0) {
      setVsbInfo({ top: 0, size: 1 });
      return;
    }
    const { scrollTop, scrollHeight, clientHeight } = view.scrollDOM;
    const winStart = windowStartLineRef.current;
    const winLines = Math.max(loadedEndLineRef.current - winStart, 1);

    let topFileLine: number;
    if (overrideTopLine !== undefined) {
      topFileLine = overrideTopLine;
    } else {
      const loadedFraction = scrollHeight > clientHeight
        ? scrollTop / (scrollHeight - clientHeight)
        : 0;
      topFileLine = winStart + loadedFraction * winLines;
    }

    const thumbTop = topFileLine / totalLines;
    const thumbSize = Math.max(
      (clientHeight / Math.max(scrollHeight, 1)) * (winLines / totalLines),
      0.02,
    );
    setVsbInfo({ top: Math.min(thumbTop, 1 - thumbSize), size: thumbSize });
    vsbSizeRef.current = thumbSize;
  }, []);

  /** Map thumb-top ratio (0-1) to the first file line that should appear at the top of the viewport. */
  const ratioToFirstVisibleLine = useCallback((ratio: number): number => {
    const totalLines = totalLinesRef.current;
    if (totalLines <= 1) return 0;
    const size = vsbSizeRef.current;
    const linesInView = Math.max(1, Math.ceil(totalLines * size));
    const maxFirst = Math.max(0, totalLines - linesInView);
    if (size >= 1 - 1e-9) return 0;
    const scrollFraction = Math.max(0, Math.min(1, ratio / (1 - size)));
    return Math.floor(scrollFraction * maxFirst);
  }, []);

  // ── Append next chunk when scrolling near the loaded-content end ─
  const maybeLoadMoreRef = useRef<(view: EditorView) => void>(() => {});
  const maybeLoadMore = useCallback((view: EditorView) => {
    if (isAppendingRef.current) return;
    const bufferId = activeBufferIdRef.current;
    const loadedEnd = loadedEndLineRef.current; // absolute file line
    const total = totalLinesRef.current;
    if (loadedEnd >= total || bufferId < 0) return;

    // Trigger prefetch when the viewport is within PREFETCH_LINES of the
    // bottom of the loaded content.
    const docLines = view.state.doc.lines;
    const vpTo = Math.min(view.viewport.to, view.state.doc.length - 1);
    const lastVisible = view.state.doc.lineAt(vpTo).number; // 1-based
    if (lastVisible < docLines - PREFETCH_LINES) return;

    // Lock BEFORE the first await so scroll events cannot re-enter.
    isAppendingRef.current = true;
    (async () => {
      // `loadedEnd` already includes line-count changes from user edits, but the
      // Rust rope only reflects them after a sync. Push edits first so that the
      // line index we fetch from matches the rope.
      await syncEditorToRust(bufferId);
      if (activeBufferIdRef.current !== bufferId) return; // tab switched meanwhile
      // Edits typed while the sync was in flight: line indices are stale again.
      // Give up this round; the re-check in finally retries after the next sync.
      if (hasUnsyncedEdits(bufferId)) return;

      const loadedEndNow = loadedEndLineRef.current;
      const totalNow = totalLinesRef.current;
      if (loadedEndNow >= totalNow) return;

      const chunk = await getLines(bufferId, loadedEndNow, CHUNK_SIZE);
      if (activeBufferIdRef.current !== bufferId) return; // tab switched during fetch
      if (hasUnsyncedEdits(bufferId)) return; // edited during fetch → stale
      if (chunk.lines.length === 0) {
        loadedEndLineRef.current = totalNow; // signal: nothing more to load
        return;
      }
      const appendText = '\n' + chunk.lines.join('\n');
      const docLen = view.state.doc.length;
      view.dispatch({
        changes: { from: docLen, to: docLen, insert: appendText },
        annotations: [virtualLoad.of(true), Transaction.addToHistory.of(false)],
      });
      if (chunk.total_lines > totalLinesRef.current) {
        totalLinesRef.current = chunk.total_lines;
      }
      loadedEndLineRef.current = loadedEndNow + chunk.lines.length;
      // No unsynced edits at this point, so Rust's exact chunk end (the rope range
      // that corresponds to the CM text) is also the new right edge of the window.
      if (isPrimaryPaneRef.current) setWindowRange(bufferId, windowStartByteOffsetRef.current, chunk.end_byte_offset);
      updateScrollbar(view);
    })()
      .catch((err) => console.error('[Editor] maybeLoadMore failed:', err))
      .finally(() => {
        isAppendingRef.current = false;
        // Re-check: the user may have scrolled further while we were loading.
        const newLoadedEnd = loadedEndLineRef.current;
        if (activeBufferIdRef.current === bufferId && newLoadedEnd < totalLinesRef.current) {
          const newDocLines = view.state.doc.lines;
          const vpTo2 = Math.min(view.viewport.to, view.state.doc.length - 1);
          const lastVis2 = view.state.doc.lineAt(vpTo2).number;
          if (lastVis2 >= newDocLines - PREFETCH_LINES) {
            setTimeout(() => maybeLoadMoreRef.current(view), 0);
          }
        }
      });
  }, [updateScrollbar]);
  useEffect(() => {
    maybeLoadMoreRef.current = maybeLoadMore;
  }, [maybeLoadMore]);

  // ── Slide the virtual-document window to cover a target line ──────
  // Called by highlightSearchMatches when the active search match falls outside
  // the currently loaded CM segment. Instead of loading all intervening content
  // (which would defeat the purpose of virtual documents for large files), we
  // replace the CM content with a fresh CHUNK_SIZE-line window centred on the
  // target line. Content before/after the window stays in the Rust rope only.
  //
  // Before sliding, any pending user edits in the current window are synced to
  // Rust so they are not lost when the window is replaced.
  //
  // noScroll: when true, the function only loads the window content and does NOT
  // dispatch a scrollIntoView effect. Used by highlightSearchMatches so that the
  // single { y: 'center' } scroll it dispatches afterwards is the sole scroll
  // intent, avoiding a race between { y: 'start' } (from here) and { y: 'center' }
  // (from the caller) that could leave the match above the visible viewport.
  const jumpToWindow = useCallback(async (targetLine: number, noScroll?: boolean, jumpOptions?: JumpOptions) => {
    const view = viewRef.current;
    if (!view || activeBufferIdRef.current < 0) return;

    // The initial `loadContent` (async `getLines(0)`) must finish first: it replaces the
    // whole document with line 0.. and would undo this jump (e.g. a jump right after the
    // tab was opened by a folder-search result).
    const loadWaitStart = Date.now();
    while (loadingRef.current && Date.now() - loadWaitStart < 10_000) {
      await new Promise<void>((r) => setTimeout(r, 20));
    }
    const bufferId = activeBufferIdRef.current;
    if (bufferId < 0) return;

    const totalLines = totalLinesRef.current;
    const lastLine = Math.max(0, totalLines - 1);
    targetLine = Math.max(0, Math.min(targetLine, lastLine));

    const size = vsbSizeRef.current;
    const linesInView = Math.max(1, Math.ceil(totalLines * size));
    const maxFirstLine = Math.max(0, totalLines - linesInView);
    const seekToBottom = maxFirstLine > 0 && targetLine >= maxFirstLine;

    // Wait for any concurrent maybeLoadMore to finish first.
    while (isAppendingRef.current) {
      await new Promise<void>((r) => setTimeout(r, 50));
    }

    const scrollToTarget = (winStart: number) => {
      if (jumpOptions?.placeCursor) {
        // Caret at the start of the target line, centred in the viewport.
        const cmLineNum = Math.max(1, Math.min(targetLine - winStart + 1, view.state.doc.lines));
        const pos = view.state.doc.line(cmLineNum).from;
        view.dispatch({
          selection: { anchor: pos },
          effects: EditorView.scrollIntoView(pos, { y: 'center' }),
        });
        updateScrollbar(view, targetLine);
        return;
      }
      if (noScroll) {
        // Caller (highlightSearchMatches) handles scrolling; just sync the scrollbar.
        updateScrollbar(view, seekToBottom ? maxFirstLine : targetLine);
        return;
      }
      if (seekToBottom) {
        const lastCmLine = view.state.doc.lines;
        view.dispatch({
          effects: EditorView.scrollIntoView(
            view.state.doc.line(lastCmLine).from,
            { y: 'end' },
          ),
        });
        updateScrollbar(view, maxFirstLine);
      } else {
        const cmLineNum = Math.min(
          targetLine - winStart + 1,
          view.state.doc.lines,
        );
        view.dispatch({
          effects: EditorView.scrollIntoView(
            view.state.doc.line(cmLineNum).from,
            { y: 'start' },
          ),
        });
        updateScrollbar(view, targetLine);
      }
    };

    // Already covered by the current window: scroll CM to the target line
    // and update the scrollbar without reloading.
    if (targetLine >= windowStartLineRef.current && targetLine < loadedEndLineRef.current) {
      scrollToTarget(windowStartLineRef.current);
      return;
    }

    // Flush any user edits in the current window to Rust before replacing it.
    await syncEditorToRust(bufferId);

    isAppendingRef.current = true;
    try {
      const startLine = seekToBottom
        ? Math.max(0, totalLines - CHUNK_SIZE)
        : Math.max(0, targetLine - Math.floor(CHUNK_SIZE / 2));
      const chunk = await getLines(bufferId, startLine, CHUNK_SIZE);
      if (activeBufferIdRef.current !== bufferId) return; // tab switched during fetch

      // Replace the entire CM document with the new window and update the line-number
      // gutter offset in a single transaction so the gutter immediately shows real
      // file line numbers (e.g. line 901 instead of 1 when window starts at file line 900).
      const newWinStart = chunk.start_line;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: chunk.lines.join('\n') },
        annotations: [virtualLoad.of(true), Transaction.addToHistory.of(false)],
        effects: [
          lineNumComp.reconfigure(
            lineNumbers({ formatNumber: (n) => String(newWinStart + n) }),
          ),
        ],
      });
      // Stale undo entries from the old window would corrupt the new content.
      resetEditorHistory(view);

      if (chunk.total_lines > totalLinesRef.current) {
        totalLinesRef.current = chunk.total_lines;
      }
      windowStartLineRef.current = chunk.start_line;
      windowStartByteOffsetRef.current = chunk.start_byte_offset;
      loadedEndLineRef.current = chunk.start_line + chunk.lines.length;
      if (isPrimaryPaneRef.current) setWindowRange(bufferId, chunk.start_byte_offset, chunk.end_byte_offset);
      scrollToTarget(chunk.start_line);
    } finally {
      isAppendingRef.current = false;
    }
  }, [updateScrollbar]);

  // ── Reload current window from Rust (called after replace operations) ──────
  // Re-fetches the same window position and replaces CM content.
  //
  // Always a non-history `virtualLoad` followed by a history reset: Replace All is
  // undone through the Rust rope snapshot (see `replaceUndo.ts`), never through CM.
  // options.markModified: also flag the tab modified (undo/redo of Replace All).
  const reloadCurrentWindowFn = useCallback(async (options?: ReloadWindowOptions) => {
    const view = viewRef.current;
    const bufferId = activeBufferIdRef.current;
    if (!view || bufferId < 0) return;

    while (isAppendingRef.current) {
      await new Promise<void>((r) => setTimeout(r, 50));
    }

    isAppendingRef.current = true;
    try {
      const startLine = windowStartLineRef.current;
      const lineCount = Math.max(loadedEndLineRef.current - startLine, CHUNK_SIZE);
      let chunk = await getLines(bufferId, startLine, lineCount);
      if (activeBufferIdRef.current !== bufferId) return;

      // The replacement may have shrunk the file below the old window start.
      if (chunk.start_line >= chunk.total_lines && chunk.total_lines > 0) {
        chunk = await getLines(bufferId, Math.max(0, chunk.total_lines - CHUNK_SIZE), CHUNK_SIZE);
        if (activeBufferIdRef.current !== bufferId) return;
      }

      const newWinStart = chunk.start_line;

      // Update refs / window range BEFORE dispatch (same as loadContent): the
      // synchronous update listener reads them.
      windowStartLineRef.current = chunk.start_line;
      windowStartByteOffsetRef.current = chunk.start_byte_offset;
      loadedEndLineRef.current = chunk.start_line + chunk.lines.length;
      totalLinesRef.current = chunk.total_lines;
      if (isPrimaryPaneRef.current) setWindowRange(bufferId, chunk.start_byte_offset, chunk.end_byte_offset);

      // Preserve scroll position: CM6 maps the old viewport through the change
      // set during a full-doc replacement, sending all positions to 0 and causing
      // the viewport to jump to the top. Save scrollTop and restore it afterwards
      // so that replace-all (and similar operations) keep the user's viewport stable.
      const savedScrollTop = view.scrollDOM.scrollTop;

      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: chunk.lines.join('\n') },
        annotations: [virtualLoad.of(true), Transaction.addToHistory.of(false)],
        effects: [
          lineNumComp.reconfigure(
            newWinStart === 0
              ? lineNumbers()
              : lineNumbers({ formatNumber: (n) => String(newWinStart + n) }),
          ),
        ],
      });
      resetEditorHistory(view);
      view.scrollDOM.scrollTop = savedScrollTop;

      // The status bar reads the line count from the tab state. Virtual (non-history)
      // reloads skip the user-edit branch of the update listener, so sync it here.
      const reloadedTotalLines = chunk.total_lines;
      const markModified = options?.markModified ?? false;
      // Byte size changed by Replace All undo/redo (reported by Rust, not derivable here).
      const reloadedTotalBytes = options?.totalBytes;
      setTabsRef.current((prev) =>
        prev.map((tb) =>
          tb.bufferId === bufferId &&
          (tb.fileInfo.total_lines !== reloadedTotalLines ||
            (markModified && !tb.fileInfo.is_modified) ||
            (reloadedTotalBytes !== undefined && tb.fileInfo.total_bytes !== reloadedTotalBytes))
            ? {
                ...tb,
                fileInfo: {
                  ...tb.fileInfo,
                  total_lines: reloadedTotalLines,
                  total_bytes: reloadedTotalBytes ?? tb.fileInfo.total_bytes,
                  is_modified: markModified ? true : tb.fileInfo.is_modified,
                },
              }
            : tb,
        ),
      );
      updateScrollbar(view);
    } finally {
      isAppendingRef.current = false;
    }
  }, [updateScrollbar]);

  // ── Reload from line 0 (called after external file change) ───────────────
  // Re-fetches from the very beginning of the file, resetting the virtual-window
  // position to line 0.  This ensures that the user always sees the freshly
  // reloaded file from the top, regardless of where the window was sitting
  // before the external change was detected.
  //
  // Unlike reloadCurrentWindowFn (which is used by replace operations and keeps
  // the viewport at the current position), this function is only used for
  // external file reloads where the entire content may have been rewritten.
  const reloadFromStartFn = useCallback(async () => {
    const view = viewRef.current;
    const bufferId = activeBufferIdRef.current;
    if (!view || bufferId < 0) return;

    while (isAppendingRef.current) {
      await new Promise<void>((r) => setTimeout(r, 50));
    }

    isAppendingRef.current = true;
    try {
      const chunk = await getLines(bufferId, 0, CHUNK_SIZE);
      if (activeBufferIdRef.current !== bufferId) return;

      // Update refs BEFORE dispatch so that the synchronous update listener
      // reads the correct window-start values (same pattern as loadContent).
      windowStartLineRef.current = 0;
      windowStartByteOffsetRef.current = 0;
      loadedEndLineRef.current = chunk.lines.length;
      totalLinesRef.current = chunk.total_lines;
      if (isPrimaryPaneRef.current) setWindowRange(bufferId, chunk.start_byte_offset, chunk.end_byte_offset);

      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: chunk.lines.join('\n') },
        annotations: [virtualLoad.of(true), Transaction.addToHistory.of(false)],
        effects: [
          lineNumComp.reconfigure(lineNumbers()),
        ],
      });
      resetEditorHistory(view);

      updateScrollbar(view);
    } finally {
      isAppendingRef.current = false;
    }
  }, [updateScrollbar]);

  // ── Initial load: first viewport only (virtual-document design) ─
  // totalLines is stored so maybeLoadMore knows when to stop.
  // Only the first CHUNK_SIZE lines are fetched here; the rest load on scroll.
  const loadContent = useCallback(async (bufferId: number, view: EditorView, totalLines: number) => {
    if (loadingRef.current) return;
    loadingRef.current = true;

    // Reset virtual-window state for the new buffer.
    activeBufferIdRef.current = bufferId;
    totalLinesRef.current = totalLines;
    windowStartLineRef.current = 0;
    windowStartByteOffsetRef.current = 0;
    loadedEndLineRef.current = 0;
    isAppendingRef.current = false;

    try {
      const chunk = await getLines(bufferId, 0, CHUNK_SIZE);
      if (activeBufferIdRef.current !== bufferId) return; // guard against race
      // This view was torn down while the fetch was in flight (e.g. React StrictMode's dev
      // double mount): a newer view owns the refs and its own load. Do not touch the
      // window state or flag the buffer "ready" on behalf of a dead view.
      if (viewRef.current !== view) return;
      // Update refs BEFORE dispatch: the update listener fires synchronously inside
      // dispatch and calls maybeLoadMore, which reads these refs. If they still hold
      // their reset values (0) at that point, maybeLoadMore would fetch line 0 again
      // and append a duplicate of the content — visible as doubled text on small files.
      loadedEndLineRef.current = chunk.lines.length;
      if (chunk.total_lines > totalLinesRef.current) {
        totalLinesRef.current = chunk.total_lines;
      }
      if (isPrimaryPaneRef.current) setWindowRange(bufferId, chunk.start_byte_offset, chunk.end_byte_offset);
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: chunk.lines.join('\n') },
        annotations: [virtualLoad.of(true), Transaction.addToHistory.of(false)],
        // Reset line-number formatter to default (window starts at file line 0).
        effects: lineNumComp.reconfigure(lineNumbers()),
      });
      updateScrollbar(view);
      // First window is in place: jumps (e.g. from folder-search results) are safe now.
      if (isPrimaryPaneRef.current) markEditorReady(bufferId);
    } catch (err) {
      console.error('[Editor] loadContent failed:', err);
    } finally {
      // A dead view's stale load must not release the lock of the live view's load.
      if (viewRef.current === view) loadingRef.current = false;
    }
  }, [updateScrollbar]);

  // ── Sync total lines when background loading finishes ───────────
  // When a large file finishes its Phase 2 background load, `tab.fileInfo.total_lines`
  // updates to the full line count. Update `totalLinesRef` and re-render the
  // virtual scrollbar thumb so the user can scroll to the end of the full file.
  useEffect(() => {
    if (tab.fileInfo.total_lines > 0 && tab.fileInfo.total_lines !== totalLinesRef.current) {
      totalLinesRef.current = tab.fileInfo.total_lines;
      const view = viewRef.current;
      if (view) {
        updateScrollbar(view);
      }
    }
  }, [tab.fileInfo.total_lines, updateScrollbar]);

  // ── Sync file metadata refs for select-all gate ─────────────────
  useEffect(() => {
    fileTotalBytesRef.current = tab.fileInfo.total_bytes;
    isFullyLoadedRef.current = tab.fileInfo.is_fully_loaded;
  }, [tab.fileInfo.total_bytes, tab.fileInfo.is_fully_loaded]);

  // ── Build the language extension for this tab ──────────────────
  const markdownLinkClick = useMarkdownLinkClick(tab.fileInfo.path || null);
  const buildLangExtension = useCallback((): Extension => {
    const ext = tab.language;
    if (!ext) return [];

    // Check built-in languages first (e.g. Markdown)
    const builtin = findBuiltinByExt(ext);
    if (builtin) {
      // Markdown also gets Ctrl+click links (wikilinks, relative files, URLs).
      return builtin.id === 'markdown' ? [builtin.build(), markdownLinkClick] : builtin.build();
    }

    // Check wordfile definitions
    for (const def of langDefs) {
      if (def.extensions.includes(ext)) {
        return buildWordfileLanguage(def);
      }
    }

    return [];
  }, [tab.language, langDefs, markdownLinkClick]);

  // ── Load entire file into CodeMirror (used by selectAll & Markdown preview) ─
  const loadFullDocument = useCallback(async (view: EditorView, bufferId: number): Promise<boolean> => {
    while (isAppendingRef.current) {
      await new Promise<void>((r) => setTimeout(r, 50));
    }

    if (windowStartLineRef.current === 0 && loadedEndLineRef.current >= totalLinesRef.current) {
      return true;
    }

    isAppendingRef.current = true;
    try {
      await syncEditorToRust(bufferId);
      const text = await getFullText(bufferId);
      if (activeBufferIdRef.current !== bufferId) return false;

      // The window start is about to become 0: remember where the user is in FILE coordinates
      // (caret + first visible line) so the replacement does not throw them back to line 1
      // (e.g. a cross-file heading jump racing with the preview's full load).
      const oldWindowStart = windowStartLineRef.current;
      const oldDoc = view.state.doc;
      const caret = view.state.selection.main;
      const caretLine = oldDoc.lineAt(caret.head);
      const caretFileLine = oldWindowStart + caretLine.number - 1;
      const caretCol = caret.head - caretLine.from;
      // A jump just dispatched `scrollIntoView` only reaches `scrollTop` in CM's next measure
      // cycle; `coordsAtPos` flushes the pending one so the scroll position below is current.
      view.coordsAtPos(caret.head);
      const scrollTop = view.scrollDOM.scrollTop;
      const topFileLine =
        oldWindowStart + oldDoc.lineAt(view.lineBlockAtHeight(scrollTop).from).number - 1;
      // Still at the very top although the caret is further down: the view is not laid out (hidden
      // editor) so its scroll could not be applied yet; keep the caret in view instead.
      const followCaret = scrollTop === 0 && caretFileLine > oldWindowStart;

      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        annotations: [virtualLoad.of(true), Transaction.addToHistory.of(false)],
        effects: [
          lineNumComp.reconfigure(lineNumbers()),
        ],
      });
      resetEditorHistory(view);

      const textByteLen = new TextEncoder().encode(text).length;
      windowStartLineRef.current = 0;
      windowStartByteOffsetRef.current = 0;
      loadedEndLineRef.current = view.state.doc.lines;
      totalLinesRef.current = view.state.doc.lines;
      if (isPrimaryPaneRef.current) setWindowRange(bufferId, 0, textByteLen);

      // Window start is 0 now, so a CM line number is `file line + 1`. Restore even when the start
      // was already 0: replacing the whole document resets the selection and scroll either way.
      {
        const doc = view.state.doc;
        const clampLine = (fileLine: number) =>
          doc.line(Math.max(1, Math.min(doc.lines, fileLine + 1)));
        const caretDocLine = clampLine(caretFileLine);
        const caretPos = caretDocLine.from + Math.min(caretCol, caretDocLine.length);
        view.dispatch({
          selection: { anchor: caretPos },
          effects: followCaret
            ? EditorView.scrollIntoView(caretPos, { y: 'center' })
            : EditorView.scrollIntoView(clampLine(topFileLine).from, { y: 'start' }),
          annotations: [virtualLoad.of(true), Transaction.addToHistory.of(false)],
        });
      }
      updateScrollbar(view);
      return true;
    } catch (err) {
      console.error('[Editor] loadFullDocument failed:', err);
      return false;
    } finally {
      isAppendingRef.current = false;
    }
  }, [updateScrollbar]);

  const loadFullDocumentRef = useRef(loadFullDocument);
  useEffect(() => {
    loadFullDocumentRef.current = loadFullDocument;
  }, [loadFullDocument]);

  // ── Editor setup (runs once per mount) ────────────────────────
  useEffect(() => {
    if (!containerRef.current) return;

    const updateListener = EditorView.updateListener.of((update: ViewUpdate) => {
      if (update.selectionSet) {
        const sel = update.state.selection.main;
        const line = update.state.doc.lineAt(sel.head);
        onCursorChange(windowStartLineRef.current + line.number - 1, sel.head - line.from);

        const isVirtualOrSync = update.transactions.some(
          (tr) => tr.annotation(virtualLoad) || tr.annotation(syncAnnotation)
        );
        if (!isVirtualOrSync) {
          markCursorMoved(tab.bufferId);
        }
        if (!sel.empty) {
          notifyEditorFocused();
        }
      }
      // Trigger incremental load when the user scrolls near the loaded-content bottom.
      if (update.viewportChanged) {
        maybeLoadMore(update.view);
        updateScrollbar(update.view);
      }
      // Detect user text edits (excluding virtual loads from Rust).
      if (update.docChanged) {
        notifyDocChange(tab.bufferId);
        const hasUserEdit = update.transactions.some(
          (tr) => tr.docChanged && !tr.annotation(virtualLoad)
        );
        if (hasUserEdit) {
          markTextEdited(tab.bufferId);
          const bufId = tab.bufferId;

          // Keep total lines and loaded range in sync with user edits
          const newDocLines = update.state.doc.lines;
          const oldDocLines = update.startState.doc.lines;
          const deltaLines = newDocLines - oldDocLines;

          const isFullDoc =
            windowStartLineRef.current === 0 &&
            loadedEndLineRef.current >= totalLinesRef.current;

          if (isFullDoc) {
            totalLinesRef.current = newDocLines;
            loadedEndLineRef.current = newDocLines;
          } else if (deltaLines !== 0) {
            loadedEndLineRef.current = Math.max(
              windowStartLineRef.current + newDocLines,
              loadedEndLineRef.current + deltaLines,
            );
            totalLinesRef.current = Math.max(
              loadedEndLineRef.current,
              totalLinesRef.current + deltaLines,
            );
          }

          const currentTotalLines = totalLinesRef.current;
          setTabsRef.current((prev) =>
            prev.map((t) => {
              if (t.bufferId !== bufId) return t;
              const modifiedChanged = !t.fileInfo.is_modified;
              const linesChanged = t.fileInfo.total_lines !== currentTotalLines;
              if (!modifiedChanged && !linesChanged) return t;
              return {
                ...t,
                fileInfo: {
                  ...t.fileInfo,
                  is_modified: true,
                  total_lines: currentTotalLines,
                },
              };
            })
          );
          updateScrollbar(update.view);

          // Forward text changes to the peer view (split view sync).
          // Skip virtualLoad transactions and transactions that already carry
          // the syncAnnotation to prevent infinite forwarding loops.
          const peer = peerViewRef.current;
          if (peer) {
            for (const tr of update.transactions) {
              if (
                tr.docChanged &&
                !tr.annotation(virtualLoad) &&
                !tr.annotation(syncAnnotation)
              ) {
                peer.dispatch({
                  changes: tr.changes,
                  annotations: [syncAnnotation.of(true)],
                });
              }
            }
          }
        }
      }
    });

    // Custom select-all: when the file is only partially loaded (virtual window),
    // fetch the full text from Rust first so that subsequent delete/paste operates
    // on the entire document rather than just the visible chunk.
    const selectAllHandler = (view: EditorView): boolean => {
      const totalLines = totalLinesRef.current;
      const winStart = windowStartLineRef.current;
      const loadedEnd = loadedEndLineRef.current;
      const bufferId = activeBufferIdRef.current;

      if (bufferId < 0) return false;

      // File already fully loaded in CM → let default selectAll handle it
      if (winStart === 0 && loadedEnd >= totalLines) return false;

      // Block select-all while background loading is still in progress
      if (!isFullyLoadedRef.current) {
        alert(tRef.current('editor.selectAllStillLoading'));
        return true;
      }

      // Block select-all for files too large to fit in JS heap / CodeMirror
      if (fileTotalBytesRef.current > SELECT_ALL_MAX_BYTES) {
        alert(tRef.current('editor.selectAllTooLarge', {
          limit: formatBytes(SELECT_ALL_MAX_BYTES),
          size: formatBytes(fileTotalBytesRef.current),
        }));
        return true;
      }

      void (async () => {
        try {
          const ok = await loadFullDocument(view, bufferId);
          if (!ok) return;
          view.dispatch({
            selection: { anchor: 0, head: view.state.doc.length },
          });
        } catch (err) {
          console.error('[Editor] selectAll full load failed:', err);
        }
      })();

      return true;
    };
    selectAllRef.current = selectAllHandler;

    const state = EditorState.create({
      doc: '',
      extensions: [
        historyComp.of(history()),
        lineNumComp.of(lineNumbers()),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        drawSelection(),
        dropCursor(),
        indentOnInput(),
        bracketMatching(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        foldGutter(),
        keymap.of([
          indentWithTab,
          smartEnterKey,
          { key: 'Mod-a', run: selectAllHandler },
          // Undo/redo: CodeMirror history first, then the Rust-side Replace All snapshot.
          { key: 'Mod-z', run: (v) => undoEditOrReplace(v, activeBufferIdRef.current), preventDefault: true },
          { key: 'Mod-y', mac: 'Mod-Shift-z', run: (v) => redoEditOrReplace(v, activeBufferIdRef.current), preventDefault: true },
          { key: 'Mod-Shift-z', run: (v) => redoEditOrReplace(v, activeBufferIdRef.current), preventDefault: true },
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        searchMatchField,
        searchHighlightTheme,
        updateListener,
        wrapComp.of(prefs.lineWrap ? EditorView.lineWrapping : []),
        langComp.of(buildLangExtension()),
        themeComp.of(prefs.theme === 'dark' ? oneDark : []),
        columnComp.of(columnMode ? columnModeExtension() : []),
        fontComp.of(EditorView.theme({
          '&': { fontSize: `${prefs.fontSize}px`, height: '100%' },
          // CM base theme sets fontFamily on .cm-scroller, so we must override it there too.
          '.cm-scroller': { fontFamily: prefs.fontFamily, overflow: 'auto' },
          '.cm-content': { fontFamily: prefs.fontFamily, minHeight: '100%' },
        })),
        readOnlyComp.of(EditorState.readOnly.of(Boolean(tab.readOnly))),
        editableComp.of(EditorView.editable.of(!tab.readOnly)),
        chromiumImeAutocorrectWorkaround(),
        webkitGtkPasteWorkaround(),
        editorContextMenuExtension({
          onOpen: (coords, v) => setContextMenu({ ...coords, view: v }),
        }),
      ],
    });

    const view = new EditorView({ state, parent: containerRef.current });
    viewRef.current = view;
    const setPeer = (v: EditorView | null) => { peerViewRef.current = v; };

    if (paneId === 'secondary') {
      registerSecondaryEditorView(tab.bufferId, view, setPeer);
    } else {
      registerEditorView(tab.bufferId, view);
      registerPeerSetter(tab.bufferId, setPeer);
      registerFullLoader(tab.bufferId, () => loadFullDocumentRef.current(view, tab.bufferId));
      registerJumpToLine(tab.bufferId, jumpToWindow);
    }
    registerReloadWindow(tab.bufferId, reloadCurrentWindowFn, paneId);
    registerReloadFromStart(tab.bufferId, reloadFromStartFn, paneId);

    // Small files may fit entirely inside CM's render viewport, so wheel
    // scrolling only changes scrollTop without firing viewportChanged.
    const onScrollerScroll = () => updateScrollbar(view);
    view.scrollDOM.addEventListener('scroll', onScrollerScroll, { passive: true });

    loadContent(tab.bufferId, view, tab.fileInfo.total_lines);
    if (!isSearchPanelFocused()) view.focus();
    prevBufferIdRef.current = tab.bufferId;

    return () => {
      // Flush any unsaved user edits to Rust before destroying the CM view.
      // syncEditorToRust captures the document text and window range synchronously,
      // then sends the IPC call fire-and-forget. This must run before
      // unregisterEditorView clears the registry and windowRangeMap.
      syncEditorToRust(prevBufferIdRef.current).catch(console.error);

      view.scrollDOM.removeEventListener('scroll', onScrollerScroll);
      if (paneId === 'secondary') {
        unregisterSecondaryEditorView(prevBufferIdRef.current, () => { peerViewRef.current = null; });
      } else {
        unregisterEditorView(prevBufferIdRef.current);
        unregisterPeerSetter(prevBufferIdRef.current);
        unregisterFullLoader(prevBufferIdRef.current);
        unregisterJumpToLine(prevBufferIdRef.current);
      }
      unregisterReloadWindow(prevBufferIdRef.current, paneId);
      unregisterReloadFromStart(prevBufferIdRef.current, paneId);
      view.destroy();
      viewRef.current = null;
      loadingRef.current = false;
      peerViewRef.current = null;
      setContextMenu(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Latest tab line count, read by the buffer-change effect below. Kept in a ref so
  // Phase 2 background-load updates of total_lines do NOT trigger a window reload.
  // (Declared before that effect so it is synced first within the same commit.)
  const tabTotalLinesRef = useRef(tab.fileInfo.total_lines);
  useEffect(() => {
    tabTotalLinesRef.current = tab.fileInfo.total_lines;
  }, [tab.fileInfo.total_lines]);

  // ── Reload when buffer changes (tab switch or reopen-with-encoding) ──
  useEffect(() => {
    const view = viewRef.current;
    if (!view || tab.bufferId === prevBufferIdRef.current) return;
    setContextMenu(null);

    const prevId = prevBufferIdRef.current;
    unregisterReloadWindow(prevId, paneId);
    unregisterReloadFromStart(prevId, paneId);
    // Disconnect peer for the old buffer.
    if (paneId === 'secondary') {
      unregisterSecondaryEditorView(prevId, () => { peerViewRef.current = null; });
    } else {
      unregisterPeerSetter(prevId);
      unregisterFullLoader(prevId);
      unregisterJumpToLine(prevId);
      // The old buffer id is gone for good (re-open replaced it): drop its view mapping,
      // window range and ready state, and wake anyone still waiting for it to become ready.
      unregisterEditorView(prevId);
    }

    prevBufferIdRef.current = tab.bufferId;

    const setPeer = (v: EditorView | null) => { peerViewRef.current = v; };
    if (paneId === 'secondary') {
      registerSecondaryEditorView(tab.bufferId, view, setPeer);
    } else {
      registerEditorView(tab.bufferId, view);
      registerPeerSetter(tab.bufferId, setPeer);
      registerFullLoader(tab.bufferId, () => loadFullDocumentRef.current(view, tab.bufferId));
      registerJumpToLine(tab.bufferId, jumpToWindow);
    }
    registerReloadWindow(tab.bufferId, reloadCurrentWindowFn, paneId);
    registerReloadFromStart(tab.bufferId, reloadFromStartFn, paneId);
    loadContent(tab.bufferId, view, tabTotalLinesRef.current);
    if (!isSearchPanelFocused()) view.focus();
  }, [tab.bufferId, paneId, loadContent, jumpToWindow, reloadCurrentWindowFn, reloadFromStartFn]);

  // ── Auto-focus when this editor tab becomes active ───────────
  useEffect(() => {
    // Pane activation must not steal focus from the find/replace panel the user just clicked.
    if (isActive && !isSearchPanelFocused()) {
      const view = viewRef.current;
      if (view) {
        view.focus();
        requestAnimationFrame(() => {
          if (isSearchPanelFocused()) return;
          if (viewRef.current && !viewRef.current.hasFocus) {
            viewRef.current.focus();
          }
        });
      }
    }
  }, [isActive]);

  // ── Hot-swap: line wrap ────────────────────────────────────────
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: wrapComp.reconfigure(prefs.lineWrap ? EditorView.lineWrapping : []),
    });
  }, [prefs.lineWrap]);

  // ── Hot-swap: theme ────────────────────────────────────────────
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: themeComp.reconfigure(prefs.theme === 'dark' ? oneDark : []),
    });
  }, [prefs.theme]);

  // ── Hot-swap: column mode ──────────────────────────────────────
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: columnComp.reconfigure(columnMode ? columnModeExtension() : []),
    });
  }, [columnMode]);

  // ── Hot-swap: read-only mode ───────────────────────────────────
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: [
        readOnlyComp.reconfigure(EditorState.readOnly.of(Boolean(tab.readOnly))),
        editableComp.reconfigure(EditorView.editable.of(!tab.readOnly)),
      ],
    });
  }, [tab.readOnly]);

  // ── Hot-swap: language ─────────────────────────────────────────
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: langComp.reconfigure(buildLangExtension()),
    });
  }, [buildLangExtension]);

  // ── Hot-swap: font size / font family ─────────────────────────
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: fontComp.reconfigure(EditorView.theme({
        '&': { fontSize: `${prefs.fontSize}px`, height: '100%' },
        '.cm-scroller': { fontFamily: prefs.fontFamily, overflow: 'auto' },
        '.cm-content': { fontFamily: prefs.fontFamily, minHeight: '100%' },
      })),
    });
  }, [prefs.fontSize, prefs.fontFamily]);

  // ── Scrollbar seek: "latest-wins" to prevent IPC call pile-up ────
  // If a window jump is already in progress, store the latest target and
  // process it once the current jump finishes instead of queuing many jumps.
  const pendingSeekLineRef = useRef<number | null>(null);
  const seekingRef = useRef(false);
  const doSeekLineRef = useRef<(line: number) => void>(() => {});

  const doSeekLine = useCallback((line: number) => {
    if (seekingRef.current) {
      pendingSeekLineRef.current = line;
      return;
    }
    seekingRef.current = true;
    pendingSeekLineRef.current = null;
    void jumpToWindow(line).finally(() => {
      seekingRef.current = false;
      const pending = pendingSeekLineRef.current;
      if (pending !== null) {
        pendingSeekLineRef.current = null;
        doSeekLineRef.current(pending);
      }
    });
  }, [jumpToWindow]);
  useEffect(() => {
    doSeekLineRef.current = doSeekLine;
  }, [doSeekLine]);

  const handleSeek = useCallback((ratio: number) => {
    const view = viewRef.current;
    if (!view) return;

    // Fast path: when the entire document is loaded into CodeMirror,
    // scroll directly via scrollDOM.scrollTop for smooth, exact positioning.
    const isFullDoc =
      windowStartLineRef.current === 0 &&
      loadedEndLineRef.current >= totalLinesRef.current;

    if (isFullDoc) {
      const { scrollHeight, clientHeight } = view.scrollDOM;
      const maxScroll = scrollHeight - clientHeight;
      if (maxScroll <= 0) {
        view.scrollDOM.scrollTop = 0;
      } else {
        const size = vsbSizeRef.current;
        const scrollFraction =
          size >= 1 - 1e-9 ? 0 : Math.max(0, Math.min(1, ratio / (1 - size)));
        view.scrollDOM.scrollTop = scrollFraction * maxScroll;
      }
      updateScrollbar(view);
      return;
    }

    doSeekLine(ratioToFirstVisibleLine(ratio));
  }, [doSeekLine, ratioToFirstVisibleLine, updateScrollbar]);

  return (
    <div style={{ position: 'relative', flex: 1, display: 'flex', overflow: 'hidden' }}>
      <div
        ref={containerRef}
        className="editor-container"
        style={{ flex: 1, overflow: 'hidden', fontFamily: prefs.fontFamily }}
      />
      <VirtualScrollbar top={vsbInfo.top} size={vsbInfo.size} onSeek={handleSeek} />
      {contextMenu && (
        <EditorContextMenu
          position={contextMenu}
          view={contextMenu.view}
          tab={tab}
          onSelectAll={handleSelectAll}
          onClose={() => setContextMenu(null)}
        />
      )}
    </div>
  );
};
