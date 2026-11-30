/**
 * DOM for the per-diagram "save as image" toolbar.
 *
 * Layout of a rendered block:
 *   .mermaidBlock            (position: relative, margins)
 *     .mermaidViewport       (overflow-x: auto; holds the <svg>)
 *     .mermaidToolbar        (direct child of the block, so it does not scroll with a wide diagram)
 */

export const MERMAID_VIEWPORT_CLASS = 'mermaidViewport';
export const MERMAID_TOOLBAR_CLASS = 'mermaidToolbar';
export const MERMAID_ACTION_ATTR = 'data-mermaid-action';

export type MermaidExportFormat = 'png' | 'svg';

export interface MermaidToolbarLabels {
  /** Tooltip / aria-label of the "save as PNG" button. */
  savePng: string;
  /** Tooltip / aria-label of the "save as SVG" button. */
  saveSvg: string;
}

const FORMATS: readonly MermaidExportFormat[] = ['png', 'svg'];

function labelFor(format: MermaidExportFormat, labels: MermaidToolbarLabels): string {
  return format === 'png' ? labels.savePng : labels.saveSvg;
}

function applyLabel(button: HTMLButtonElement, label: string): void {
  button.title = label;
  button.setAttribute('aria-label', label);
}

/** Wraps nothing itself: callers append the returned viewport to the block. */
export function createViewport(svgMarkup: string): HTMLDivElement {
  const viewport = document.createElement('div');
  viewport.className = MERMAID_VIEWPORT_CLASS;
  viewport.innerHTML = svgMarkup;
  return viewport;
}

/** Appends the toolbar (replacing an existing one) as a direct child of `block`. */
export function appendToolbar(block: HTMLElement, labels: MermaidToolbarLabels): void {
  block.querySelector(`:scope > .${MERMAID_TOOLBAR_CLASS}`)?.remove();
  const toolbar = document.createElement('div');
  toolbar.className = MERMAID_TOOLBAR_CLASS;
  toolbar.setAttribute('role', 'toolbar');
  for (const format of FORMATS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'mermaidSaveBtn';
    button.setAttribute(MERMAID_ACTION_ATTR, format);
    button.textContent = format.toUpperCase();
    applyLabel(button, labelFor(format, labels));
    toolbar.appendChild(button);
  }
  block.appendChild(toolbar);
}

/** Re-applies localised tooltips to existing buttons (UI language switch). */
export function refreshToolbarLabels(container: HTMLElement, labels: MermaidToolbarLabels): void {
  container.querySelectorAll<HTMLButtonElement>(`.${MERMAID_TOOLBAR_CLASS} [${MERMAID_ACTION_ATTR}]`).forEach((button) => {
    const format = button.getAttribute(MERMAID_ACTION_ATTR);
    if (format === 'png' || format === 'svg') applyLabel(button, labelFor(format, labels));
  });
}
