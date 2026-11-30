/**
 * Pure helpers that turn a rendered Mermaid `<svg>` into a standalone SVG file / PNG blob.
 *
 * The live preview SVG cannot be exported as-is: `sizeSvg()` styles it with
 * `calc(Npx * var(--preview-zoom))` (meaningless outside the page), and the page-level
 * `* { box-sizing: border-box }` is missing once the SVG is rasterised in an offscreen `Image`.
 */
import type { MermaidTheme } from './mermaidCache';

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';

/** PNG scale relative to the diagram's natural size. */
export const PNG_DEFAULT_SCALE = 2;
const MAX_EDGE_PX = 8192;
// NOTE: fine for WebView2; some macOS WKWebView versions cap a canvas at ~16.7M pixels (4096x4096) and
// then hand `null` to the `toBlob` callback. Re-check with large diagrams when testing on macOS.
const MAX_PIXELS = 50_000_000;

/** Fixed colors (not CSS variables) so exports do not depend on the surrounding page. */
const BACKGROUND: Record<MermaidTheme, string> = {
  default: '#ffffff',
  dark: '#1e1e1e',
};

export function exportBackground(theme: MermaidTheme): string {
  return BACKGROUND[theme];
}

/**
 * Raised when the SVG cannot be rasterised (canvas tainted by `<foreignObject>` on WebKit, or the
 * image failed to load). The caller may retry with a `htmlLabels:false` compatibility render.
 */
export class SvgRasterizeError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SvgRasterizeError';
  }
}

export interface PreparedSvg {
  /** Standalone SVG document text. */
  markup: string;
  /** Natural size in CSS px. */
  width: number;
  height: number;
}

export interface PrepareSvgOptions {
  /** Adds a full-size background `<rect>`; `null` keeps the SVG transparent. */
  background: string | null;
}

export function hasForeignObject(svg: Element): boolean {
  return svg.querySelector('foreignObject') !== null;
}

/** Parses SVG markup (as produced by mermaid) with the HTML parser, like the preview does. */
export function parseSvgMarkup(markup: string): SVGSVGElement | null {
  const host = document.createElement('div');
  host.innerHTML = markup;
  return host.querySelector('svg');
}

interface NaturalBox {
  minX: number;
  minY: number;
  width: number;
  height: number;
}

function readPreviewZoom(svg: SVGSVGElement): number {
  const raw = parseFloat(getComputedStyle(svg).getPropertyValue('--preview-zoom'));
  return raw > 0 ? raw : 1;
}

/** A plain numeric `width` / `height` attribute ("640", "640px"); `%`, `em`, `auto`... are rejected. */
function numericAttr(svg: SVGSVGElement, name: 'width' | 'height'): number | null {
  const raw = svg.getAttribute(name)?.trim() ?? '';
  const match = /^(\d+(?:\.\d+)?)(?:px)?$/.exec(raw);
  const value = match ? parseFloat(match[1]) : NaN;
  return value > 0 ? value : null;
}

/**
 * `viewBox` first; then numeric `width`/`height` attributes (works on detached SVGs); then
 * `getBBox()`; finally the on-screen size divided by the preview zoom. The last two need a
 * rendered (mounted) SVG and are skipped / fail harmlessly on detached ones.
 */
function naturalBox(svg: SVGSVGElement): NaturalBox | null {
  const vb = svg.viewBox.baseVal;
  if (vb && vb.width > 0 && vb.height > 0) {
    return { minX: vb.x, minY: vb.y, width: vb.width, height: vb.height };
  }
  const attrWidth = numericAttr(svg, 'width');
  const attrHeight = numericAttr(svg, 'height');
  if (attrWidth && attrHeight) {
    return { minX: 0, minY: 0, width: attrWidth, height: attrHeight };
  }
  try {
    const bbox = svg.getBBox();
    if (bbox.width > 0 && bbox.height > 0) {
      return { minX: bbox.x, minY: bbox.y, width: bbox.width, height: bbox.height };
    }
  } catch {
    // detached / not rendered: fall through
  }
  const rect = svg.getBoundingClientRect();
  const zoom = readPreviewZoom(svg);
  if (rect.width > 0 && rect.height > 0) {
    return { minX: 0, minY: 0, width: rect.width / zoom, height: rect.height / zoom };
  }
  return null;
}

/**
 * Clones `svg` and returns a standalone, zoom-independent SVG document.
 *
 * Serialised with `XMLSerializer` on purpose: `outerHTML` would emit HTML syntax (`<br>`, no
 * xhtml namespace on `<foreignObject>` children) that an `Image` refuses to load.
 */
export function prepareExportSvg(svg: SVGSVGElement, { background }: PrepareSvgOptions): PreparedSvg {
  const box = naturalBox(svg);
  if (!box) throw new Error('Cannot determine the diagram size');

  const clone = svg.cloneNode(true) as SVGSVGElement;
  for (const prop of ['width', 'height', 'max-width', 'min-width']) clone.style.removeProperty(prop);
  if (!clone.getAttribute('style')?.trim()) clone.removeAttribute('style');

  if (!clone.getAttribute('viewBox')) {
    clone.setAttribute('viewBox', `${box.minX} ${box.minY} ${box.width} ${box.height}`);
  }
  clone.setAttribute('width', String(box.width));
  clone.setAttribute('height', String(box.height));
  // Namespaced form: a plain `setAttribute('xmlns')` can end up duplicated by XMLSerializer.
  clone.setAttributeNS(XMLNS_NS, 'xmlns', SVG_NS);

  const style = document.createElementNS(SVG_NS, 'style');
  style.textContent = '*,*::before,*::after{box-sizing:border-box}';
  clone.insertBefore(style, clone.firstChild);

  if (background) {
    // `viewBox` origin is usually negative (e.g. -8 -8): the rect must start there, not at 0,0.
    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('x', String(box.minX));
    rect.setAttribute('y', String(box.minY));
    rect.setAttribute('width', String(box.width));
    rect.setAttribute('height', String(box.height));
    rect.setAttribute('fill', background);
    rect.setAttribute('stroke', 'none');
    // Inline style beats any rule in the diagram's embedded <style> that might match `rect`.
    rect.style.fill = background;
    rect.style.stroke = 'none';
    rect.style.opacity = '1';
    clone.insertBefore(rect, style.nextSibling);
  }

  let markup = new XMLSerializer().serializeToString(clone);
  if (/\bxlink:/.test(markup) && !/xmlns:xlink=/.test(markup)) {
    markup = markup.replace(/^<svg\b/, `<svg xmlns:xlink="${XLINK_NS}"`);
  }
  return { markup, width: box.width, height: box.height };
}

/** Scale that keeps both edges and the total pixel count within safe canvas limits. */
export function clampScale(width: number, height: number, wanted: number): number {
  const byEdge = MAX_EDGE_PX / Math.max(width, height);
  const byArea = Math.sqrt(MAX_PIXELS / (width * height));
  return Math.max(0.1, Math.min(wanted, byEdge, byArea));
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new SvgRasterizeError('The SVG could not be loaded as an image'));
    img.src = src;
  });
}

/**
 * Rasterises standalone SVG markup. A `data:` URL is used (not `blob:`): it is the most reliable
 * way to keep the canvas origin-clean across WebView engines.
 */
export async function svgToPngBlob(
  prepared: PreparedSvg,
  options: { background: string; scale?: number },
): Promise<Blob> {
  const scale = clampScale(prepared.width, prepared.height, options.scale ?? PNG_DEFAULT_SCALE);
  const canvasWidth = Math.max(1, Math.ceil(prepared.width * scale));
  const canvasHeight = Math.max(1, Math.ceil(prepared.height * scale));

  const img = await loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(prepared.markup)}`);

  const canvas = document.createElement('canvas');
  canvas.width = canvasWidth;
  canvas.height = canvasHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context is unavailable');
  ctx.fillStyle = options.background;
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  try {
    ctx.drawImage(img, 0, 0, canvasWidth, canvasHeight);
    return await new Promise<Blob>((resolve, reject) => {
      try {
        canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('PNG encoding failed'))), 'image/png');
      } catch (err) {
        reject(err);
      }
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'SecurityError') {
      throw new SvgRasterizeError('The canvas was tainted by the SVG', { cause: err });
    }
    throw err;
  }
}
