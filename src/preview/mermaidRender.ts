import {
  getCachedSvg,
  nextMermaidId,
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
/** Theme the (module-global) mermaid singleton is currently initialised with. */
let initializedTheme: MermaidTheme | null = null;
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

/** mermaid.initialize() is global state, so it is re-applied whenever the requested theme changes. */
function ensureTheme(mermaid: MermaidApi, theme: MermaidTheme): void {
  if (initializedTheme === theme) return;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    theme,
    fontFamily: FONT_FAMILY,
    suppressErrorRendering: true,
  });
  initializedTheme = theme;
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

/**
 * Renders a diagram through the serial queue (cache-aware).
 *
 * Cancellation is checked before the task starts and after it finishes; an in-flight
 * `mermaid.render` itself cannot be interrupted, but cancelled tasks never pile up in the queue.
 */
export async function renderMermaid(
  source: string,
  theme: MermaidTheme,
  { signal, delayMs = MERMAID_RENDER_DELAY_MS }: MermaidRenderOptions,
): Promise<MermaidRenderOutcome> {
  const cached = getCachedSvg(theme, source);
  if (cached) return { status: 'ok', entry: cached };

  await sleep(delayMs, signal);
  if (signal.aborted) return { status: 'aborted' };

  return enqueue(async (): Promise<MermaidRenderOutcome> => {
    if (signal.aborted) return { status: 'aborted' };

    // Another task may have rendered the same source while this one was waiting.
    const again = getCachedSvg(theme, source);
    if (again) return { status: 'ok', entry: again };

    const id = nextMermaidId();
    try {
      const mermaid = await loadMermaid();
      if (signal.aborted) return { status: 'aborted' };
      ensureTheme(mermaid, theme);
      // NOTE: no 3rd (container) argument — mermaid must measure in the visible document body.
      // An offscreen / display:none container makes getBBox() return 0x0 (blank diagrams).
      const { svg } = await mermaid.render(id, source);
      const entry: MermaidSvgEntry = { svg, idPrefix: id };
      setCachedSvg(theme, source, entry);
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
