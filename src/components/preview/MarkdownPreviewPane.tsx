import React, { useMemo, useEffect, useLayoutEffect, useRef } from 'react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import {
  BookOpen,
  ArrowUpDown,
  X,
  FileQuestion,
  AlertTriangle,
  Loader2,
  FileText,
} from 'lucide-react';
import { useTranslation } from '../../i18n';
import { syncScrollAtom } from '../../store/previewAtoms';
import { closeSplitAtom } from '../../store/splitAtoms';
import { getEditorView } from '../../store/previewBridge';
import { useMarkdownSource } from '../../hooks/useMarkdownSource';
import { renderMarkdown } from '../../preview/renderMarkdown';
import { postProcessCodeBlocks } from '../../preview/postProcess';
import { postProcessMermaid } from '../../preview/postProcessMermaid';
import type { MermaidTheme } from '../../preview/mermaidCache';
import { setupMermaidExport, type MermaidExportContext } from '../../preview/mermaidExportActions';
import { editorPrefsAtom } from '../../store/atoms';
import { setupLinkInterception } from '../../preview/linkInterception';
import type { LinkInterceptionHandlers } from '../../preview/linkInterception';
import { useOpenLink } from '../../hooks/useOpenLink';
import { usePendingPreviewAnchor } from '../../hooks/usePendingPreviewAnchor';
import { showToastAtom } from '../../store/toastAtoms';
import { postProcessImages } from '../../preview/imagePaths';
import { setupScrollSync } from '../../preview/scrollSync';
import { setCachedPreviewSelection } from '../../print/selectionHelper';
import { usePreviewZoom } from '../../hooks/usePreviewZoom';
import { PREVIEW_PANE_ATTR } from '../../store/previewZoom';
import { PreviewZoomControl } from './PreviewZoomControl';
import styles from './MarkdownPreviewPane.module.css';

const PANE_ATTRS = { [PREVIEW_PANE_ATTR]: 'true' };

export const MarkdownPreviewPane: React.FC = () => {
  const t = useTranslation();
  const [syncScroll, setSyncScroll] = useAtom(syncScrollAtom);
  const closeSplit = useSetAtom(closeSplitAtom);
  const prefs = useAtomValue(editorPrefsAtom);

  const { status, content, tabId, bufferId, filePath, fileName } = useMarkdownSource();
  const contentRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const { previewZoom, zoomIn, zoomOut, zoomReset } = usePreviewZoom(paneRef, contentRef);
  const syncScrollRef = useRef(syncScroll);
  useEffect(() => {
    syncScrollRef.current = syncScroll;
  }, [syncScroll]);

  // NOTE: `t` is a new function on every render, so memo/effect deps use the derived strings instead.
  const frontmatterLabel = t('preview.frontmatter');
  const copyTitle = t('preview.copyCode');
  const copiedTitle = t('preview.copied');

  // Remembers (per buffer) whether the user expanded the frontmatter card; the preview HTML is
  // replaced on every edit, which would otherwise reset <details> back to collapsed. The pane stays
  // mounted across tab switches, hence the bufferId key. A ref avoids re-renders.
  const frontmatterOpenRef = useRef<Map<number, boolean>>(new Map());

  // Compile markdown to sanitized HTML
  const rendered = useMemo(() => {
    if (status !== 'ready' || !content) {
      return { html: '' };
    }
    return renderMarkdown(content, { frontmatterLabel });
  }, [status, content, frontmatterLabel]);

  // React 19 re-assigns innerHTML whenever the `dangerouslySetInnerHTML` object identity changes, which
  // would wipe the post-processed DOM (highlighting, copy buttons, image paths, frontmatter state) on
  // any unrelated re-render such as a zoom change. Keep the identity stable per HTML string.
  const htmlProps = useMemo(() => ({ __html: rendered.html }), [rendered.html]);

  // Re-apply the remembered expanded state right after the HTML is swapped (before paint)
  useLayoutEffect(() => {
    const details = contentRef.current?.querySelector<HTMLDetailsElement>('details.frontmatter');
    if (details) {
      details.open = frontmatterOpenRef.current.get(bufferId) ?? false;
    }
  }, [rendered.html, bufferId]);

  // `toggle` does not bubble, so listen in the capture phase on the container
  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    const onToggle = (e: Event) => {
      const target = e.target;
      if (target instanceof HTMLDetailsElement && target.classList.contains('frontmatter')) {
        frontmatterOpenRef.current.set(bufferId, target.open);
      }
    };
    el.addEventListener('toggle', onToggle, true);
    return () => el.removeEventListener('toggle', onToggle, true);
  }, [bufferId]);

  // Links: heading anchors scroll, http(s) opens externally, [[notes]] / relative files open in
  // the editor. Handlers live in a ref so the click listener is bound only once.
  const openLink = useOpenLink();
  const showToast = useSetAtom(showToastAtom);
  const linkHandlersRef = useRef<LinkInterceptionHandlers | null>(null);
  useEffect(() => {
    linkHandlersRef.current = {
      onNote: (link) => {
        void openLink(link, { docPath: filePath, fromPreview: true });
      },
      onAnchorMissing: (heading) => {
        showToast(t('link.anchorNotFound', { heading }));
      },
    };
  });

  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    return setupLinkInterception(el, () => linkHandlersRef.current!);
  }, []);

  // Cross-file heading links followed from this preview: scroll once the target is rendered.
  usePendingPreviewAnchor({
    contentRef,
    status,
    sourceTabId: tabId,
    onMissing: (heading) => showToast(t('link.anchorNotFound', { heading })),
  });

  // Mermaid diagrams. Separate from the image/code effect so that a theme or locale change does not
  // re-run those, and declared BEFORE it so fence -> .mermaidBlock conversion (sync part) happens first.
  // The cleanup aborts pending renders of the previous HTML snapshot.
  const mermaidTheme: MermaidTheme = prefs.theme === 'dark' ? 'dark' : 'default';
  const mermaidErrorLabel = t('preview.mermaidError');
  const mermaidRenderingLabel = t('preview.mermaidRendering');
  const mermaidTooLargeLabel = t('preview.mermaidTooLarge');
  const mermaidTooManyLabel = t('preview.mermaidTooMany');
  const mermaidSavePngLabel = t('preview.mermaidSavePng');
  const mermaidSaveSvgLabel = t('preview.mermaidSaveSvg');
  useEffect(() => {
    const el = contentRef.current;
    if (!el || status !== 'ready') return;

    const controller = new AbortController();
    void postProcessMermaid(el, {
      theme: mermaidTheme,
      signal: controller.signal,
      staleScope: String(bufferId),
      labels: {
        error: mermaidErrorLabel,
        rendering: mermaidRenderingLabel,
        tooLarge: mermaidTooLargeLabel,
        tooMany: mermaidTooManyLabel,
      },
      actionLabels: { savePng: mermaidSavePngLabel, saveSvg: mermaidSaveSvgLabel },
    }).catch((err) => {
      console.error('[preview] Mermaid post-processing failed:', err);
    });
    return () => controller.abort();
  }, [
    rendered.html,
    status,
    bufferId,
    mermaidTheme,
    mermaidErrorLabel,
    mermaidRenderingLabel,
    mermaidTooLargeLabel,
    mermaidTooManyLabel,
    mermaidSavePngLabel,
    mermaidSaveSvgLabel,
  ]);

  // "Save diagram as PNG / SVG": delegated click handling, bound once; context read on each click.
  const exportContextRef = useRef<MermaidExportContext | null>(null);
  useEffect(() => {
    exportContextRef.current = { filePath, fileName, t, notify: showToast };
  });
  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    return setupMermaidExport(el, () => exportContextRef.current!);
  }, []);

  // Post-process images & syntax highlighting whenever HTML or filePath updates
  useEffect(() => {
    const el = contentRef.current;
    if (!el || status !== 'ready') return;

    void postProcessImages(el, filePath);
    void postProcessCodeBlocks(el, {
      copyTitle,
      copiedTitle,
    });
  }, [rendered.html, filePath, status, copyTitle, copiedTitle]);

  // Editor -> Preview scroll sync
  useEffect(() => {
    const el = contentRef.current;
    if (!el || status !== 'ready' || bufferId < 0) return;

    const view = getEditorView(bufferId);
    if (!view) return;

    return setupScrollSync(view, el, () => syncScrollRef.current);
  }, [bufferId, status]);

  // Track preview selection for intelligent print detection
  useEffect(() => {
    const handleSelectionChange = () => {
      const container = contentRef.current;
      if (!container) return;

      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        return;
      }

      const range = sel.getRangeAt(0);
      if (
        container.contains(range.commonAncestorContainer) ||
        container.contains(sel.anchorNode) ||
        container.contains(sel.focusNode)
      ) {
        const text = sel.toString();
        if (text.trim()) {
          const wrapper = document.createElement('div');
          wrapper.appendChild(range.cloneContents());
          setCachedPreviewSelection({ html: wrapper.innerHTML, text });
        }
      }
    };

    document.addEventListener('selectionchange', handleSelectionChange);
    return () => {
      document.removeEventListener('selectionchange', handleSelectionChange);
      setCachedPreviewSelection(null);
    };
  }, []);

  const renderContent = () => {
    if (status === 'not_markdown') {
      return (
        <div className={styles.placeholderBox}>
          <FileQuestion size={40} className={styles.placeholderIcon} />
          <div className={styles.placeholderTitle}>{t('preview.notMarkdown')}</div>
        </div>
      );
    }

    if (status === 'loading') {
      return (
        <div className={styles.placeholderBox}>
          <Loader2 size={40} className={`${styles.placeholderIcon} ${styles.spinner}`} />
          <div className={styles.placeholderTitle}>{t('preview.loading')}</div>
        </div>
      );
    }

    if (status === 'too_large') {
      return (
        <div className={styles.placeholderBox}>
          <AlertTriangle size={40} className={styles.placeholderIcon} />
          <div className={styles.placeholderTitle}>{t('preview.tooLarge')}</div>
        </div>
      );
    }

    if (!rendered.html) {
      return (
        <div className={styles.placeholderBox}>
          <FileText size={40} className={styles.placeholderIcon} />
          <div className={styles.placeholderTitle}>{t('preview.empty')}</div>
        </div>
      );
    }

    return (
      <div
        className={styles.markdownBody}
        dangerouslySetInnerHTML={htmlProps}
      />
    );
  };

  return (
    <div ref={paneRef} className={styles.pane} tabIndex={-1} {...PANE_ATTRS}>
      <div className={styles.header}>
        <div className={styles.headerLeft}>
          <span className={styles.headerTitle}>
            <BookOpen size={14} />
            {t('preview.title')}
          </span>
          {fileName && <span className={styles.fileNameBadge}>({fileName})</span>}
        </div>
        <div className={styles.headerActions}>
          <PreviewZoomControl
            zoom={previewZoom}
            onZoomIn={zoomIn}
            onZoomOut={zoomOut}
            onReset={zoomReset}
          />
          <button
            type="button"
            className={`${styles.actionBtn} ${syncScroll ? styles.actionBtnActive : ''}`}
            title={t('preview.syncScroll')}
            onClick={() => setSyncScroll((v) => !v)}
          >
            <ArrowUpDown size={14} />
          </button>
          <button
            type="button"
            className={styles.actionBtn}
            title={t('preview.close')}
            onClick={() => closeSplit()}
          >
            <X size={14} />
          </button>
        </div>
      </div>
      <div
        ref={contentRef}
        data-preview-container="true"
        className={styles.contentContainer}
      >
        {renderContent()}
      </div>
    </div>
  );
};
