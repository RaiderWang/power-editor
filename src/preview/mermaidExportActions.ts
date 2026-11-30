/**
 * "Save diagram as PNG / SVG": click delegation for the preview toolbar, export pipeline,
 * save dialog and file write.
 *
 * Pipeline: pick the live SVG -> (if it has `<foreignObject>`) fall back to a `htmlLabels:false`
 * compatibility render where needed -> standalone SVG -> PNG blob / SVG text -> `save()` path ->
 * `writeFile` (the returned path is used verbatim so it stays inside the dialog-granted fs scope).
 */
import { save } from '@tauri-apps/plugin-dialog';
import { writeFile } from '@tauri-apps/plugin-fs';
import type { TFunction } from '../i18n';
import { getParentDir, joinPath } from '../utils/pathUtils';
import type { MermaidTheme } from './mermaidCache';
import {
  exportBackground,
  hasForeignObject,
  parseSvgMarkup,
  prepareExportSvg,
  SvgRasterizeError,
  svgToPngBlob,
} from './mermaidExport';
import { renderMermaidForExport } from './mermaidRender';
import { MERMAID_BLOCK_SELECTOR } from './mermaidSelectors';
import { MERMAID_ACTION_ATTR, MERMAID_VIEWPORT_CLASS, type MermaidExportFormat } from './mermaidToolbar';

export interface MermaidExportContext {
  /** Path of the Markdown document, if saved; used to pick a default folder. */
  filePath: string | null;
  /** Document name (with extension) used for the default file name. */
  fileName: string;
  t: TFunction;
  /** Non-blocking user feedback (toast). */
  notify: (message: string) => void;
}

/** Blocks in these states show a stale / placeholder / error view and must not be exported. */
const NOT_READY_CLASSES = ['mermaidStale', 'mermaidPending', 'mermaidError'];

/** One export at a time (conversion + dialog + write are async; double-clicks would stack dialogs). */
let exportInFlight = false;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** File name without extension, with characters illegal on Windows replaced; '' when nothing usable. */
function defaultBaseName(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  // eslint-disable-next-line no-control-regex
  return stem.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim();
}

function defaultSavePath(ctx: MermaidExportContext, index: number, format: MermaidExportFormat): string {
  const stem = defaultBaseName(ctx.fileName);
  // Unsaved tabs have an empty fileName: avoid "diagram-diagram-1".
  const name = stem ? `${stem}-diagram-${index + 1}.${format}` : `diagram-${index + 1}.${format}`;
  return ctx.filePath ? joinPath(getParentDir(ctx.filePath), name) : name;
}

/** Theme the visible SVG was rendered with (the block may carry a different "target" theme while stale). */
function blockTheme(block: HTMLElement): MermaidTheme {
  return block.dataset.mermaidSvgTheme === 'dark' ? 'dark' : 'default';
}

/** `htmlLabels:false` render of the block's source, parsed into a detached `<svg>`. */
async function renderCompatSvg(source: string, theme: MermaidTheme): Promise<SVGSVGElement> {
  const outcome = await renderMermaidForExport(source, theme, { signal: new AbortController().signal });
  if (outcome.status === 'error') throw new Error(outcome.message);
  if (outcome.status === 'aborted') throw new Error('Render was cancelled');
  const svg = parseSvgMarkup(outcome.entry.svg);
  if (!svg) throw new Error('Rendered diagram contains no SVG');
  return svg;
}

async function buildPng(liveSvg: SVGSVGElement, source: string, theme: MermaidTheme): Promise<Uint8Array> {
  const background = exportBackground(theme);
  const rasterize = async (svg: SVGSVGElement): Promise<Uint8Array> => {
    const blob = await svgToPngBlob(prepareExportSvg(svg, { background: null }), { background });
    return new Uint8Array(await blob.arrayBuffer());
  };

  if (!hasForeignObject(liveSvg)) return rasterize(liveSvg);
  try {
    return await rasterize(liveSvg);
  } catch (err) {
    // WebKit taints the canvas for <foreignObject>; retry with plain-SVG-text labels.
    if (!(err instanceof SvgRasterizeError)) throw err;
    console.warn('[mermaid-export] foreignObject rasterisation failed, using compatibility render:', err);
    return rasterize(await renderCompatSvg(source, theme));
  }
}

async function buildSvg(liveSvg: SVGSVGElement, source: string, theme: MermaidTheme): Promise<Uint8Array> {
  let svg = liveSvg;
  if (hasForeignObject(liveSvg)) {
    // External SVG editors often drop <foreignObject> text, so prefer the plain-text render.
    try {
      svg = await renderCompatSvg(source, theme);
    } catch (err) {
      console.warn('[mermaid-export] compatibility render failed, exporting the preview SVG:', err);
    }
  }
  const background = theme === 'dark' ? exportBackground(theme) : null;
  return new TextEncoder().encode(prepareExportSvg(svg, { background }).markup);
}

async function exportBlock(
  block: HTMLElement,
  index: number,
  format: MermaidExportFormat,
  ctx: MermaidExportContext,
): Promise<void> {
  const { t } = ctx;
  const source = block.dataset.mermaidSrc ?? '';
  const liveSvg = block.querySelector<SVGSVGElement>(`.${MERMAID_VIEWPORT_CLASS} svg`);
  if (!liveSvg || !source || NOT_READY_CLASSES.some((c) => block.classList.contains(c))) {
    ctx.notify(t('preview.mermaidSaveNoDiagram'));
    return;
  }
  const theme = blockTheme(block);

  // Ask for the path first: cancelling then costs nothing.
  const path = await save({
    defaultPath: defaultSavePath(ctx, index, format),
    filters: [{ name: format === 'png' ? 'PNG image' : 'SVG image', extensions: [format] }],
  });
  if (!path) return;

  const bytes = format === 'png' ? await buildPng(liveSvg, source, theme) : await buildSvg(liveSvg, source, theme);
  await writeFile(path, bytes);
  ctx.notify(t('preview.mermaidSaved', { path }));
}

function setBusy(block: HTMLElement, busy: boolean): void {
  block.querySelectorAll<HTMLButtonElement>(`[${MERMAID_ACTION_ATTR}]`).forEach((button) => {
    button.disabled = busy;
    if (busy) button.setAttribute('aria-busy', 'true');
    else button.removeAttribute('aria-busy');
  });
}

/**
 * Wires the toolbar buttons of every diagram in `container` (event delegation, bound once).
 * `getContext` is read on each click so the latest labels / document info are used.
 * Returns the cleanup function.
 */
export function setupMermaidExport(container: HTMLElement, getContext: () => MermaidExportContext): () => void {
  const onClick = (event: MouseEvent): void => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const button = target.closest<HTMLButtonElement>(`[${MERMAID_ACTION_ATTR}]`);
    const block = button?.closest<HTMLElement>(MERMAID_BLOCK_SELECTOR);
    if (!button || !block || !container.contains(block)) return;

    event.preventDefault();
    event.stopPropagation();
    if (exportInFlight) return;

    const format = button.getAttribute(MERMAID_ACTION_ATTR);
    if (format !== 'png' && format !== 'svg') return;
    const index = Array.from(container.querySelectorAll(MERMAID_BLOCK_SELECTOR)).indexOf(block);
    const ctx = getContext();

    exportInFlight = true;
    setBusy(block, true);
    exportBlock(block, Math.max(index, 0), format, ctx)
      .catch((err: unknown) => {
        console.error('[mermaid-export] Failed to save diagram:', err);
        ctx.notify(ctx.t('preview.mermaidSaveFailed', { error: errorMessage(err) }));
      })
      .finally(() => {
        exportInFlight = false;
        setBusy(block, false);
      });
  };

  container.addEventListener('click', onClick);
  return () => container.removeEventListener('click', onClick);
}
