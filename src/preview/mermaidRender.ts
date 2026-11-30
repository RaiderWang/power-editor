import {
  getCachedExportSvg,
  getCachedSvg,
  nextMermaidId,
  setCachedExportSvg,
  setCachedSvg,
  type MermaidSvgEntry,
  type MermaidTheme,
} from './mermaidCache';

/** At most this many diagrams are rendered per document; later ones stay as source. */
export const MERMAID_MAX_BLOCKS = 50;
/** Diagram sources longer than this (in UTF-16 chars) are not rendered. */
export const MERMAID_MAX_SOURCE_CHARS = 50 * 1024;
/** Cache-miss renders wait this long first, so a burst of keystrokes only renders the last state. */
export const MERMAID_RENDER_DELAY_MS = 250;

const FONT_FAMILY = '"Segoe UI", system-ui, -apple-system, "Microsoft YaHei", "PingFang SC", sans-serif';

type MermaidApi = (typeof import('mermaid'))['default'];

let mermaidPromise: Promise<MermaidApi> | null = null;
/** Config fingerprint (`theme:htmlLabels`) the (module-global) mermaid singleton is currently initialised with. */
let initializedKey: string | null = null;
/** Tail of the serial render queue. */
let queueTail: Promise<unknown> = Promise.resolve();

function loadMermaid(): Promise<MermaidApi> {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid')
      .then((m) => m.default)
      .catch((err) => {
        mermaidPromise = null; // allow a retry on the next render
        throw err;
      });
  }
  return mermaidPromise;
}

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queueTail.then(task, task);
  queueTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * mermaid.initialize() is global state, so it is re-applied whenever the requested theme or label
 * mode changes. Safe because all renders run through the serial queue, and `initialize` resets to
 * defaults first (so a compatibility render never leaks into the next preview render).
 *
 * `htmlLabels:false` (export only) makes labels plain SVG <text> instead of <foreignObject>, which
 * WebKit would taint the canvas with. The root-level key takes precedence over the deprecated
 * per-diagram ones, but flowchart is set as well for safety.
 */
function ensureConfig(mermaid: MermaidApi, theme: MermaidTheme, htmlLabels: boolean): void {
  const key = `${theme}:${htmlLabels}`;
  if (initializedKey === key) return;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    theme,
    fontFamily: FONT_FAMILY,
    suppressErrorRendering: true,
    ...(htmlLabels ? {} : { htmlLabels: false, flowchart: { htmlLabels: false } }),
  });
  initializedKey = key;
}

export type MermaidRenderOutcome =
  | { status: 'ok'; entry: MermaidSvgEntry }
  | { status: 'error'; message: string }
  /** Cancelled before it started / before the result was used. */
  | { status: 'aborted' };

export interface MermaidRenderOptions {
  signal: AbortSignal;
  /** Debounce before a cache-miss render starts. Defaults to {@link MERMAID_RENDER_DELAY_MS}. */
  delayMs?: number;
}

/** Cache pair a render mode reads from / writes to (preview and export caches never mix). */
interface RenderCache {
  htmlLabels: boolean;
  get: (theme: MermaidTheme, source: string) => MermaidSvgEntry | undefined;
  set: (theme: MermaidTheme, source: string, entry: MermaidSvgEntry) => void;
}

const PREVIEW_CACHE: RenderCache = { htmlLabels: true, get: getCachedSvg, set: setCachedSvg };
const EXPORT_CACHE: RenderCache = { htmlLabels: false, get: getCachedExportSvg, set: setCachedExportSvg };

/**
 * Renders a diagram through the serial queue (cache-aware).
 *
 * Cancellation is checked before the task starts and after it finishes; an in-flight
 * `mermaid.render` itself cannot be interrupted, but cancelled tasks never pile up in the queue.
 */
export function renderMermaid(
  source: string,
  theme: MermaidTheme,
  { signal, delayMs = MERMAID_RENDER_DELAY_MS }: MermaidRenderOptions,
): Promise<MermaidRenderOutcome> {
  return renderWith(PREVIEW_CACHE, source, theme, signal, delayMs);
}

/**
 * Compatibility render for PNG/SVG export: labels are plain SVG text (no `<foreignObject>`), which
 * canvas-based export needs on WebKit and which external SVG editors display correctly. The result
 * lives in a separate cache and never touches the preview's cache or stale memory.
 */
export function renderMermaidForExport(
  source: string,
  theme: MermaidTheme,
  { signal }: { signal: AbortSignal },
): Promise<MermaidRenderOutcome> {
  return renderWith(EXPORT_CACHE, source, theme, signal, 0);
}

async function renderWith(
  cache: RenderCache,
  source: string,
  theme: MermaidTheme,
  signal: AbortSignal,
  delayMs: number,
): Promise<MermaidRenderOutcome> {
  const cached = cache.get(theme, source);
  if (cached) return { status: 'ok', entry: cached };

  await sleep(delayMs, signal);
  if (signal.aborted) return { status: 'aborted' };

  return enqueue(async (): Promise<MermaidRenderOutcome> => {
    if (signal.aborted) return { status: 'aborted' };

    // Another task may have rendered the same source while this one was waiting.
    const again = cache.get(theme, source);
    if (again) return { status: 'ok', entry: again };

    const id = nextMermaidId();
    try {
      const mermaid = await loadMermaid();
      if (signal.aborted) return { status: 'aborted' };
      ensureConfig(mermaid, theme, cache.htmlLabels);
      // NOTE: no 3rd (container) argument — mermaid must measure in the visible document body.
      // An offscreen / display:none container makes getBBox() return 0x0 (blank diagrams).
      const { svg } = await mermaid.render(id, source);
      const entry: MermaidSvgEntry = { svg, idPrefix: id };
      cache.set(theme, source, entry);
      return signal.aborted ? { status: 'aborted' } : { status: 'ok', entry };
    } catch (err) {
      if (signal.aborted) return { status: 'aborted' };
      const message = err instanceof Error ? err.message : String(err);
      return { status: 'error', message };
    } finally {
      // Mermaid can leave its temporary measuring container / error node in <body> on failure.
      document.getElementById(`d${id}`)?.remove();
      document.getElementById(id)?.remove();
    }
  });
}
