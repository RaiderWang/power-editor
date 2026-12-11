import { useState, useEffect, useRef } from 'react';
import { useAtomValue } from 'jotai';
import { activeTabAtom } from '../store/atoms';
import { previewEligibilityAtom } from '../store/previewAtoms';
import {
  getEditorView,
  subscribeDocChange,
} from '../store/previewBridge';
import { loadFullText } from '../utils/loadFullText';

export interface MarkdownSourceState {
  status: 'ready' | 'not_markdown' | 'loading' | 'too_large';
  /** Document text; always `''` unless it belongs to the active tab (see `status`). */
  content: string;
  /** Active tab id (`null` when none). `status === 'ready'` guarantees `content` is this tab's. */
  tabId: string | null;
  bufferId: number;
  filePath: string | null;
  fileName: string;
}

/** Text together with the tab/buffer it was loaded from. */
interface LoadedSource {
  tabId: string;
  bufferId: number;
  text: string;
}

export function useMarkdownSource(): MarkdownSourceState {
  const activeTab = useAtomValue(activeTabAtom);
  const eligibility = useAtomValue(previewEligibilityAtom);

  // The text is stored WITH its origin. After a tab switch, the first render already sees the new
  // active tab while the state still holds the previous tab's text (the load starts in an effect);
  // without the origin check that render would report `ready` with the old document.
  const [loaded, setLoaded] = useState<LoadedSource | null>(null);
  const [isDocLoading, setIsDocLoading] = useState(false);

  const bufferId = activeTab?.bufferId ?? -1;
  const filePath = activeTab?.fileInfo.path || null;
  const fileName = activeTab
    ? (activeTab.fileInfo.path ? activeTab.fileInfo.path.split(/[/\\]/).pop() ?? '' : activeTab.untitledName ?? '')
    : '';

  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const tabId = activeTab?.id ?? null;
  const sourceMatches = loaded !== null && loaded.tabId === tabId && loaded.bufferId === bufferId;

  // Derive status
  let status: MarkdownSourceState['status'];
  if (!activeTab || !eligibility.canPreview) {
    status = eligibility.reason ?? 'not_markdown';
  } else if (isDocLoading || !sourceMatches) {
    status = 'loading';
  } else {
    status = 'ready';
  }

  useEffect(() => {
    if (!tabId || bufferId < 0 || !eligibility.canPreview) {
      return;
    }

    const currentTabId = tabId;
    const currentBufId = bufferId;
    let isCancelled = false;

    const loadContent = async () => {
      setIsDocLoading(true);
      const text = await loadFullText(currentBufId);
      if (isCancelled) return;
      setLoaded({ tabId: currentTabId, bufferId: currentBufId, text });
      setIsDocLoading(false);
    };

    void loadContent();

    // Listen to document edits
    const unsubscribe = subscribeDocChange(currentBufId, () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = setTimeout(() => {
        if (isCancelled) return;
        const view = getEditorView(currentBufId);
        if (view) {
          setLoaded({
            tabId: currentTabId,
            bufferId: currentBufId,
            text: view.state.doc.toString(),
          });
        }
      }, 150);
    });

    return () => {
      isCancelled = true;
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
      unsubscribe();
    };
  }, [
    tabId,
    bufferId,
    eligibility.canPreview,
  ]);

  return {
    status,
    content: eligibility.canPreview && sourceMatches ? loaded.text : '',
    tabId,
    bufferId,
    filePath,
    fileName,
  };
}
