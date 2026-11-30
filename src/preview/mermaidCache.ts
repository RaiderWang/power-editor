/**
 * Caches for rendered Mermaid SVGs.
 *
 * Mermaid bakes the `id` passed to `render()` into the SVG (`<style>#id ...`, `marker id="id_..."`,
 * `url(#id_...)`). Re-inserting the same string twice would create duplicate DOM ids — e.g. two
 * identical diagrams, or the preview plus the print container (the preview lives in a hidden `.app`
 * while printing, and `url(#...)` would resolve to the hidden copy, dropping arrows/gradients).
 * Entries therefore remember the id prefix used at render time, and every insertion rewrites it
 * to a fresh instance id.
 */

export type MermaidTheme = 'dark' | 'default';

export interface MermaidSvgEntry {
  svg: string;
  /** Id passed to `mermaid.render()` when this SVG was produced. */
  idPrefix: string;
}

const MAX_CACHE_ENTRIES = 120;
const MAX_STALE_ENTRIES = 200;

const svgCache = new Map<string, MermaidSvgEntry>();
const staleCache = new Map<string, MermaidSvgEntry>();

let idCounter = 0;

/**
 * Unique render/instance id. The trailing `x` terminates the number so that replacing
 * `mmd1x` can never hit the middle of `mmd12x`.
 */
export function nextMermaidId(): string {
  idCounter += 1;
  return `mmd${idCounter}x`;
}

function touch<T>(map: Map<string, T>, key: string, value: T, limit: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function svgKey(theme: MermaidTheme, source: string): string {
  return `${theme}\u0000${source}`;
}

/** LRU lookup: a hit refreshes the entry's recency. */
export function getCachedSvg(theme: MermaidTheme, source: string): MermaidSvgEntry | undefined {
  const key = svgKey(theme, source);
  const hit = svgCache.get(key);
  if (hit) touch(svgCache, key, hit, MAX_CACHE_ENTRIES);
  return hit;
}

export function setCachedSvg(theme: MermaidTheme, source: string, entry: MermaidSvgEntry): void {
  touch(svgCache, svgKey(theme, source), entry, MAX_CACHE_ENTRIES);
}

/** Last successfully rendered SVG of the block at `scopeKey` (`bufferId:ordinal`), used while editing. */
export function getStaleSvg(scopeKey: string): MermaidSvgEntry | undefined {
  return staleCache.get(scopeKey);
}

export function setStaleSvg(scopeKey: string, entry: MermaidSvgEntry): void {
  touch(staleCache, scopeKey, entry, MAX_STALE_ENTRIES);
}

/**
 * Export-only cache (SVGs rendered with `htmlLabels:false` for PNG/SVG export). Kept apart from
 * `svgCache` / `staleCache` so the preview never picks up a compatibility render.
 */
const MAX_EXPORT_ENTRIES = 20;
const exportCache = new Map<string, MermaidSvgEntry>();

function exportKey(theme: MermaidTheme, source: string): string {
  return `export:${svgKey(theme, source)}`;
}

export function getCachedExportSvg(theme: MermaidTheme, source: string): MermaidSvgEntry | undefined {
  const key = exportKey(theme, source);
  const hit = exportCache.get(key);
  if (hit) touch(exportCache, key, hit, MAX_EXPORT_ENTRIES);
  return hit;
}

export function setCachedExportSvg(theme: MermaidTheme, source: string, entry: MermaidSvgEntry): void {
  touch(exportCache, exportKey(theme, source), entry, MAX_EXPORT_ENTRIES);
}

/** Returns SVG markup whose ids are unique for this insertion. */
export function instantiateSvg(entry: MermaidSvgEntry): string {
  return entry.svg.replaceAll(entry.idPrefix, nextMermaidId());
}
