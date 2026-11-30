import './mermaid.css';
import {
  getCachedSvg,
  getStaleSvg,
  instantiateSvg,
  setStaleSvg,
  type MermaidSvgEntry,
  type MermaidTheme,
} from './mermaidCache';
import {
  MERMAID_MAX_BLOCKS,
  MERMAID_MAX_SOURCE_CHARS,
  renderMermaid,
} from './mermaidRender';
import { isMermaidPre, MERMAID_BLOCK_CLASS, MERMAID_BLOCK_SELECTOR } from './mermaidSelectors';
import {
  appendToolbar,
  createViewport,
  refreshToolbarLabels,
  type MermaidToolbarLabels,
} from './mermaidToolbar';

export interface MermaidLabels {
  /** Prefix of the error line, e.g. "Mermaid error". */
  error: string;
  /** Placeholder while the diagram is being rendered. */
  rendering: string;
  /** Shown above the source when it exceeds the per-diagram size limit. */
  tooLarge: string;
  /** Shown above the source when the per-document diagram limit is exceeded. */
  tooMany: string;
}

export const DEFAULT_MERMAID_LABELS: MermaidLabels = {
  error: 'Mermaid error',
  rendering: 'Rendering diagram…',
  tooLarge: 'Diagram source is too large to render',
  tooMany: 'Too many diagrams in this document; not rendered',
};

export interface PostProcessMermaidOptions {
  /** Theme to render with; blocks rendered with another theme are re-rendered. */
  theme: MermaidTheme;
  /** Cancels pending work (effect cleanup). Cancelled tasks never write to the DOM. */
  signal: AbortSignal;
  labels?: MermaidLabels;
  /**
   * Scope for the "last successful SVG" memory (usually the buffer id). When set, a block being
   * edited keeps showing its previous diagram (dimmed) until the new one is ready.
   */
  staleScope?: string;
  /** Keep an already-rendered SVG visible (dimmed) while re-rendering. Default true; print uses false. */
  preserveExisting?: boolean;
  /** Overrides the debounce before cache-miss renders (print passes 0). */
  delayMs?: number;
  /**
   * Re-process blocks even if they already carry the target theme. Needed for DOM cloned from the
   * live preview (print selection): its SVG ids would duplicate those of the hidden preview, and
   * `url(#...)` would resolve to the hidden copy. Cached SVGs are re-inserted with fresh ids.
   */
  force?: boolean;
  /**
   * Tooltips of the "save as PNG / SVG" toolbar. Passing them adds the toolbar to rendered
   * diagrams (and keeps them localised on a language switch); omitted (print) means no toolbar.
   */
  actionLabels?: MermaidToolbarLabels;
}

const ERROR_LINE_CLASS = 'mermaidErrorLine';
const NOTE_CLASS = 'mermaidNote';
const PENDING_CLASS = 'mermaidPending';
const STALE_CLASS = 'mermaidStale';
const ERROR_CLASS = 'mermaidError';
const MAX_ERROR_CHARS = 400;

/** Which label a text line is built from, so it can be re-localised when the UI language changes. */
type LabelKind = 'error' | 'tooLarge' | 'tooMany';

function clearBlock(block: HTMLElement): void {
  block.replaceChildren();
  block.classList.remove(PENDING_CLASS, STALE_CLASS, ERROR_CLASS);
  delete block.dataset.mermaidSvgTheme;
}

function errorLineText(labels: MermaidLabels, rawMessage: string): string {
  return `${labels.error}: ${rawMessage.trim().slice(0, MAX_ERROR_CHARS)}`;
}

/** Re-applies localised text to already-final error / note lines (language switch). */
function refreshLabels(
  container: HTMLElement,
  labels: MermaidLabels,
  actionLabels: MermaidToolbarLabels | undefined,
): void {
  container.querySelectorAll<HTMLElement>(`${MERMAID_BLOCK_SELECTOR} [data-label-kind]`).forEach((el) => {
    const kind = el.dataset.labelKind as LabelKind;
    el.textContent = kind === 'error' ? errorLineText(labels, el.dataset.rawMessage ?? '') : labels[kind];
  });
  // Rendered blocks are skipped when their theme is unchanged, so their toolbar tooltips are refreshed here.
  if (actionLabels) refreshToolbarLabels(container, actionLabels);
}

function buildSourceFallback(source: string): HTMLPreElement {
  // No `data-line` here: the outer .mermaidBlock already carries the scroll anchor.
  const pre = document.createElement('pre');
  const code = document.createElement('code');
  code.textContent = source;
  pre.appendChild(code);
  return pre;
}

function buildLine(className: string, text: string, kind: LabelKind, rawMessage?: string): HTMLDivElement {
  const el = document.createElement('div');
  el.className = className;
  el.textContent = text;
  el.dataset.labelKind = kind;
  if (rawMessage !== undefined) el.dataset.rawMessage = rawMessage;
  return el;
}

/** Natural size × preview zoom on screen; `print.css` caps it to the page width. */
function sizeSvg(svg: SVGSVGElement): void {
  const width = svg.viewBox.baseVal.width;
  const height = svg.viewBox.baseVal.height;
  if (!(width > 0) || !(height > 0)) return;
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  svg.style.width = `calc(${width}px * var(--preview-zoom, 1))`;
  svg.style.maxWidth = 'none';
  svg.style.height = 'auto';
}

/** Inserts an SVG (with freshly generated ids) into the block. Mermaid sanitises its own output. */
function showSvg(
  block: HTMLElement,
  entry: MermaidSvgEntry,
  theme: MermaidTheme,
  actionLabels: MermaidToolbarLabels | undefined,
): void {
  clearBlock(block);
  const viewport = createViewport(instantiateSvg(entry));
  block.appendChild(viewport);
  const svg = viewport.querySelector('svg');
  if (svg) sizeSvg(svg);
  if (svg && actionLabels) appendToolbar(block, actionLabels);
  block.dataset.mermaidTheme = theme;
  // Theme the visible SVG was actually rendered with (differs from mermaidTheme while stale).
  block.dataset.mermaidSvgTheme = theme;
}

function showSourceFallback(
  block: HTMLElement,
  source: string,
  kind: 'tooLarge' | 'tooMany',
  labels: MermaidLabels,
  theme: MermaidTheme,
): void {
  clearBlock(block);
  block.classList.add(ERROR_CLASS);
  block.append(buildLine(NOTE_CLASS, labels[kind], kind), buildSourceFallback(source));
  block.dataset.mermaidTheme = theme;
}

function showRenderError(
  block: HTMLElement,
  source: string,
  message: string,
  labels: MermaidLabels,
  theme: MermaidTheme,
): void {
  block.classList.remove(PENDING_CLASS);
  block.classList.add(ERROR_CLASS);
  block.querySelector(`.${ERROR_LINE_CLASS}`)?.remove();
  // Keep the previous diagram (dimmed) only if it belongs to the current theme; a leftover
  // SVG of the other theme would sit unreadably on the page, so fall back to the source.
  const svg = block.querySelector('svg');
  if (!svg || block.dataset.mermaidSvgTheme !== theme) {
    block.replaceChildren(buildSourceFallback(source));
    delete block.dataset.mermaidSvgTheme;
    block.classList.remove(STALE_CLASS);
  }
  const rawMessage = message.trim().slice(0, MAX_ERROR_CHARS);
  block.appendChild(buildLine(ERROR_LINE_CLASS, errorLineText(labels, rawMessage), 'error', rawMessage));
  block.dataset.mermaidTheme = theme;
}

/** Replaces `<pre><code class="language-mermaid">` fences with `.mermaidBlock` containers. */
function convertFences(container: HTMLElement): void {
  for (const pre of Array.from(container.querySelectorAll<HTMLPreElement>('pre'))) {
    if (pre.closest(MERMAID_BLOCK_SELECTOR) || !isMermaidPre(pre)) continue;
    const block = document.createElement('div');
    block.className = MERMAID_BLOCK_CLASS;
    const dataLine = pre.getAttribute('data-line');
    if (dataLine) block.setAttribute('data-line', dataLine);
    block.dataset.mermaidSrc = (pre.querySelector('code')?.textContent ?? '').replace(/\s+$/, '');
    pre.replaceWith(block);
  }
}

interface PendingBlock {
  block: HTMLElement;
  source: string;
  staleKey: string | null;
}

/**
 * Renders Mermaid diagrams inside a preview/print container.
 *
 * Handles two kinds of nodes: fresh `language-mermaid` fences, and already-rendered
 * `.mermaidBlock`s whose `data-mermaid-theme` no longer matches `theme`.
 * Everything up to the first `await` is synchronous (fence conversion + cache hits), so it
 * can run before `postProcessCodeBlocks` touches the same container. Resolves once all
 * pending renders finished or were cancelled.
 */
export async function postProcessMermaid(
  container: HTMLElement,
  options: PostProcessMermaidOptions,
): Promise<void> {
  const {
    theme,
    signal,
    labels = DEFAULT_MERMAID_LABELS,
    staleScope,
    preserveExisting = true,
    delayMs,
    force = false,
    actionLabels,
  } = options;

  convertFences(container);
  // Final error / note lines keep their old-language text otherwise (such blocks are skipped below).
  refreshLabels(container, labels, actionLabels);

  const blocks = Array.from(container.querySelectorAll<HTMLElement>(`${MERMAID_BLOCK_SELECTOR}[data-mermaid-src]`));
  const pending: PendingBlock[] = [];

  blocks.forEach((block, index) => {
    if (!force && block.dataset.mermaidTheme === theme) return;

    const source = block.dataset.mermaidSrc ?? '';
    // Position-based (a new fence inserted above may briefly borrow a neighbour's previous image;
    // accepted: cheap and only visible while the new block is still being typed). Theme is part of
    // the key so a diagram of the other theme is never revived.
    const staleKey = staleScope !== undefined ? `${theme}:${staleScope}:${index}` : null;

    if (!source.trim()) {
      clearBlock(block);
      block.dataset.mermaidTheme = theme;
      return;
    }
    if (index >= MERMAID_MAX_BLOCKS) {
      showSourceFallback(block, source, 'tooMany', labels, theme);
      return;
    }
    if (source.length > MERMAID_MAX_SOURCE_CHARS) {
      showSourceFallback(block, source, 'tooLarge', labels, theme);
      return;
    }

    // Synchronous cache hit: no placeholder, no flicker.
    const cached = getCachedSvg(theme, source);
    if (cached) {
      showSvg(block, cached, theme, actionLabels);
      if (staleKey) setStaleSvg(staleKey, cached);
      return;
    }

    // Interim visual while the (debounced) render is pending.
    if (preserveExisting && block.querySelector('svg')) {
      block.classList.add(STALE_CLASS);
    } else {
      const stale = preserveExisting && staleKey ? getStaleSvg(staleKey) : undefined;
      if (stale) {
        showSvg(block, stale, theme, actionLabels);
        delete block.dataset.mermaidTheme; // not final: still needs a real render
        block.classList.add(STALE_CLASS);
      } else {
        clearBlock(block);
        block.classList.add(PENDING_CLASS);
        block.textContent = labels.rendering;
      }
    }
    pending.push({ block, source, staleKey });
  });

  if (pending.length === 0) return;

  await Promise.all(
    pending.map(async ({ block, source, staleKey }) => {
      const outcome = await renderMermaid(source, theme, { signal, delayMs });
      // The preview HTML may have been replaced / the block detached / the source changed meanwhile.
      if (
        outcome.status === 'aborted' ||
        signal.aborted ||
        !container.contains(block) ||
        block.dataset.mermaidSrc !== source
      ) {
        return;
      }
      if (outcome.status === 'ok') {
        showSvg(block, outcome.entry, theme, actionLabels);
        if (staleKey) setStaleSvg(staleKey, outcome.entry);
      } else {
        showRenderError(block, source, outcome.message, labels, theme);
      }
    }),
  );
}
