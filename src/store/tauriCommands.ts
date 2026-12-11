import { invoke } from '@tauri-apps/api/core';
import type {
  FileInfo,
  LineChunk,
  EditOp,
  SearchParams,
  FindResult,
  ReplaceAllOutcome,
  WordfileDef,
} from '../types';
import type { AppSession } from '../types/session';
import type { FileEntry } from '../types/explorer';
import type { WorkspaceSearchParams } from '../types/workspaceSearch';

// ──────────────────────────────────────────────────────────────
// File operations
// ──────────────────────────────────────────────────────────────

/** Get file size in bytes (lightweight metadata-only check, no file read). */
export const getFileSize = (path: string): Promise<number> =>
  invoke('get_file_size', { path });

export const openFile = (path: string, requestId: string, readOnly?: boolean): Promise<FileInfo> =>
  invoke('open_file', { path, requestId, readOnly: readOnly ?? false });

export const newBuffer = (): Promise<FileInfo> =>
  invoke('new_buffer');

export const closeBuffer = (bufferId: number): Promise<void> =>
  invoke('close_buffer', { bufferId });

export const saveBuffer = (bufferId: number): Promise<void> =>
  invoke('save_buffer', { bufferId });

export const saveBufferAs = (bufferId: number, path: string): Promise<FileInfo> =>
  invoke('save_buffer_as', { bufferId, path });

export const setReadOnly = (bufferId: number, readOnly: boolean): Promise<FileInfo> =>
  invoke('set_read_only', { bufferId, readOnly });

export const renameBuffer = (bufferId: number, newName: string): Promise<FileInfo> =>
  invoke('rename_buffer', { bufferId, newName });

/**
 * Re-read the file from disk into the existing buffer (same bufferId).
 * Call this after the user confirms accepting an externally-made change.
 * The frontend must clear the textEdited flag and reload the CM view afterwards.
 */
export const reloadBuffer = (bufferId: number): Promise<FileInfo> =>
  invoke('reload_buffer', { bufferId });

// ──────────────────────────────────────────────────────────────
// Text access (virtual document)
// ──────────────────────────────────────────────────────────────

export const getLines = (bufferId: number, startLine: number, count: number): Promise<LineChunk> =>
  invoke('get_lines', { bufferId, startLine, count });

/** Return the full Rope content as a single string (used by select-all on large virtual docs). */
export const getFullText = (bufferId: number): Promise<string> =>
  invoke('get_full_text', { bufferId });

export const applyEdit = (bufferId: number, op: EditOp): Promise<FileInfo> =>
  invoke('apply_edit', { bufferId, op });

export const getBufferInfo = (bufferId: number): Promise<FileInfo> =>
  invoke('get_buffer_info', { bufferId });

// ──────────────────────────────────────────────────────────────
// Search & Replace
// ──────────────────────────────────────────────────────────────

export const findAll = (bufferId: number, params: SearchParams, maxResults = 10000): Promise<FindResult> =>
  invoke('find_all', { bufferId, params, maxResults });

/** Undo the last Replace All (Rope snapshot). `null` = nothing to undo. */
export const undoReplaceAll = (bufferId: number): Promise<FileInfo | null> =>
  invoke('undo_replace_all', { bufferId });

/** Redo a Replace All that was undone. `null` = nothing to redo. */
export const redoReplaceAll = (bufferId: number): Promise<FileInfo | null> =>
  invoke('redo_replace_all', { bufferId });

/**
 * Replace All runs as a background job in Rust (progress arrives via the
 * `replace:progress` event). Resolves to `null` when cancelled (buffer untouched),
 * otherwise the match count and the refreshed `FileInfo`.
 */
export const replaceAll = (
  bufferId: number,
  params: SearchParams,
  replacement: string,
): Promise<ReplaceAllOutcome | null> =>
  invoke('replace_all', { bufferId, params, replacement });

/** Ask a running Replace All of this buffer to stop. Resolves to whether one was running. */
export const cancelReplaceAll = (bufferId: number): Promise<boolean> =>
  invoke('cancel_replace_all', { bufferId });

export const replaceOne = (bufferId: number, from: number, to: number, replacement: string): Promise<void> =>
  invoke('replace_one', { bufferId, from, to, replacement });

// ──────────────────────────────────────────────────────────────
// Encoding & Line Endings
// ──────────────────────────────────────────────────────────────

export const getSupportedEncodings = (): Promise<string[]> =>
  invoke('get_supported_encodings');

export const changeEncoding = (bufferId: number, encoding: string): Promise<FileInfo> =>
  invoke('change_encoding', { bufferId, encoding });

/** Re-open the file with a different encoding. Returns a new FileInfo with a new bufferId. */
export const reopenWithEncoding = (bufferId: number, encoding: string): Promise<FileInfo> =>
  invoke('reopen_with_encoding', { bufferId, encoding });

export const convertLineEndings = (bufferId: number, target: 'LF' | 'CRLF'): Promise<FileInfo> =>
  invoke('convert_line_endings', { bufferId, target });

// ──────────────────────────────────────────────────────────────
// Wordfile / Syntax
// ──────────────────────────────────────────────────────────────

export const loadWordfiles = (): Promise<WordfileDef[]> =>
  invoke('load_wordfiles');

export const parseWordfileContent = (content: string): Promise<WordfileDef> =>
  invoke('parse_wordfile_content', { content });

export const importWordfileFromPath = (path: string): Promise<WordfileDef> =>
  invoke('import_wordfile_from_path', { path });

export const saveImportedWordfile = (path: string): Promise<WordfileDef> =>
  invoke('save_imported_wordfile', { path });

// ──────────────────────────────────────────────────────────────
// Session / Scratch
// ──────────────────────────────────────────────────────────────

/** Export a buffer's full Rope to a scratch file. Returns the scratch file path. */
export const exportBufferToScratch = (bufferId: number): Promise<string> =>
  invoke('export_buffer_to_scratch', { bufferId });

/**
 * Create a new buffer from scratch file content, then delete the scratch file.
 * `originalPath` is restored as the buffer's path (empty string = unsaved new file).
 */
export const openScratchAsBuffer = (
  scratchPath: string,
  originalPath: string,
  encoding: string,
  lineEnding: string,
): Promise<FileInfo> =>
  invoke('open_scratch_as_buffer', { scratchPath, originalPath, encoding, lineEnding });

/** Persist session JSON to app_data_dir/session.json. */
export const saveSession = (session: AppSession): Promise<void> =>
  invoke('save_session', { session });

/** Load session from app_data_dir/session.json. Returns null if none exists. */
export const loadSession = (): Promise<AppSession | null> =>
  invoke('load_session');

/** Delete only session.json (scratch files remain for restore to use). */
export const clearSession = (): Promise<void> =>
  invoke('clear_session');

/** Delete all orphaned scratch files after restore is complete. */
export const cleanupScratchDir = (): Promise<void> =>
  invoke('cleanup_scratch_dir');

/** Tell Rust to exit the process after session has been saved. */
export const confirmCloseApp = (): Promise<void> =>
  invoke('confirm_close_app');

// ──────────────────────────────────────────────────────────────
// CSV Conversion
// ──────────────────────────────────────────────────────────────

export interface CsvDetectResult {
  delimiter: string;
  field_widths: number[];
}

export interface CsvToFixedWidthOptions {
  delimiter: string;
  fieldWidths: number[];
  ignoreSingleQuotes: boolean;
  ignoreDoubleQuotes: boolean;
}

export const csvDetect = (bufferId: number, maxLines: number): Promise<CsvDetectResult> =>
  invoke('csv_detect', { bufferId, maxLines });

export const csvToFixedWidth = (bufferId: number, opts: CsvToFixedWidthOptions): Promise<FileInfo> =>
  invoke('csv_to_fixed_width', {
    bufferId,
    delimiter: opts.delimiter,
    fieldWidths: opts.fieldWidths,
    ignoreSingleQuotes: opts.ignoreSingleQuotes,
    ignoreDoubleQuotes: opts.ignoreDoubleQuotes,
  });

// ──────────────────────────────────────────────────────────────
// Shell / Explorer Integration (Windows)
// ──────────────────────────────────────────────────────────────

/** Returns "registered" | "needs_update" | "not_registered". */
export const checkExplorerIntegration = (): Promise<string> =>
  invoke('check_explorer_integration');

/** Write (or overwrite) the Explorer right-click context menu entry. */
export const registerExplorerIntegration = (): Promise<void> =>
  invoke('register_explorer_integration');

/** Remove the Explorer right-click context menu entry. */
export const unregisterExplorerIntegration = (): Promise<void> =>
  invoke('unregister_explorer_integration');

/**
 * Return the file path passed as a CLI argument when the app was launched
 * (e.g. via the Explorer "用 Power Editor 打开" context menu).
 * Returns null if no file was passed, or if already consumed.
 */
export const getStartupFile = (): Promise<string | null> =>
  invoke('get_startup_file');

// ──────────────────────────────────────────────────────────────
// Keybindings Persistence
// ──────────────────────────────────────────────────────────────

/** Load custom keybindings JSON from app_data_dir/keybindings.json. */
export const loadKeybindings = (): Promise<string> =>
  invoke('load_keybindings');

/** Save custom keybindings JSON to app_data_dir/keybindings.json. */
export const saveKeybindingsToFile = (data: string): Promise<void> =>
  invoke('save_keybindings', { data });

// ──────────────────────────────────────────────────────────────
// Printing
// ──────────────────────────────────────────────────────────────

/** Trigger native window printing (useful for macOS WKWebView). */
export const printWindow = (): Promise<void> =>
  invoke('print_window');

// ──────────────────────────────────────────────────────────────
// File Explorer operations
// ──────────────────────────────────────────────────────────────

export const listDirectory = (path: string): Promise<FileEntry[]> =>
  invoke('list_directory', { path });

/**
 * Resolves Markdown image links (doc-relative, Obsidian vault-relative, shortest path or bare
 * filename) to absolute file paths. Entries that cannot be found are `null`.
 */
export const resolveImagePaths = (docPath: string, links: string[]): Promise<(string | null)[]> =>
  invoke('resolve_image_paths', { docPath, links });

/**
 * Resolves note link targets (`[[entities/Foo]]`, relative `.md` links; WITHOUT `#heading`) to
 * absolute file paths. A missing `.md` is appended automatically. Unresolved entries are `null`.
 */
export const resolveNoteLinks = (docPath: string, targets: string[]): Promise<(string | null)[]> =>
  invoke('resolve_note_links', { docPath, targets });

/**
 * 0-based line of the first Markdown (ATX) heading matching `heading` in the buffer's full Rope
 * (case-insensitive text or GitHub-style slug), `null` when absent. Works while the file is
 * still loading (scans what is loaded so far).
 */
export const findHeadingLine = (bufferId: number, heading: string): Promise<number | null> =>
  invoke('find_heading_line', { bufferId, heading });

export const createFile = (path: string): Promise<void> =>
  invoke('create_file', { path });

export const createDirectory = (path: string): Promise<void> =>
  invoke('create_directory', { path });

export const renamePath = (oldPath: string, newPath: string): Promise<void> =>
  invoke('rename_path', { oldPath, newPath });

export const deletePath = (path: string): Promise<void> =>
  invoke('delete_path', { path });

export const revealInExplorer = (path: string): Promise<void> =>
  invoke('reveal_in_explorer', { path });



// ──────────────────────────────────────────────────────────────
// Folder search (Explorer sidebar)
// ──────────────────────────────────────────────────────────────

/**
 * Starts a folder search. Resolves once the job runs (rejects on invalid input such as a
 * bad regex); results stream through `workspace-search:batch` / `workspace-search:done`
 * events tagged with `jobId`. Starting a search cancels all older ones.
 */
export const workspaceSearchStart = (jobId: string, params: WorkspaceSearchParams): Promise<void> =>
  invoke('workspace_search_start', { jobId, params });

/** Stops a running folder search. Resolves to whether it was still running. */
export const workspaceSearchCancel = (jobId: string): Promise<boolean> =>
  invoke('workspace_search_cancel', { jobId });
