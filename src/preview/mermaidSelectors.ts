/** Case-insensitive so that ```Mermaid / ```MERMAID fences are recognised too. */
const MERMAID_LANG_RE = /(?:^|\s)language-mermaid(?:\s|$)/i;

/** Class of the container that replaces a mermaid fenced block in the preview DOM. */
export const MERMAID_BLOCK_CLASS = 'mermaidBlock';
export const MERMAID_BLOCK_SELECTOR = `.${MERMAID_BLOCK_CLASS}`;

/** True for `<pre><code class="language-mermaid">` fences that still carry the raw source. */
export function isMermaidPre(pre: HTMLElement): boolean {
  const code = pre.querySelector('code');
  return !!code && MERMAID_LANG_RE.test(code.className);
}

/** True when `pre` is a mermaid source fence, or the plain-text fallback inside a rendered block. */
export function shouldSkipCodeBlockProcessing(pre: HTMLElement): boolean {
  return isMermaidPre(pre) || pre.closest(MERMAID_BLOCK_SELECTOR) !== null;
}
