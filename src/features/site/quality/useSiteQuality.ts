import { useCallback, useEffect, useRef, useState } from 'react';
import { sendSiteCommand } from '../../../native/siteBridge';
import type { SiteEvent } from '../types';
import { applyQualityEvent, createQualityDialog, type QualityDialogState } from './qualityState';

const PROBE_TIMEOUT_MS = 2800;
const SELECT_TIMEOUT_MS = 5000;
let nextId = 0;

export interface SiteQualityController {
  enabled: boolean;
  open: boolean;
  state: QualityDialogState | null;
  show: () => void;
  /** Consumed by RoomScreen before fullscreen/history Back handling. */
  dismiss: () => boolean;
  retry: () => void;
  select: (id: string) => void;
}

interface SiteQualityOptions {
  enabled: boolean;
  pageUrl: string;
  onEvent: (listener: (event: SiteEvent) => void) => () => void;
}

/** This channel is local to the playback WebView; it never calls the room client. */
export function useSiteQuality({ enabled: available, pageUrl, onEvent }: SiteQualityOptions): SiteQualityController {
  const enabled = available && pageUrl.length > 0;
  const [state, setState] = useState<QualityDialogState | null>(null);
  const stateRef = useRef<QualityDialogState | null>(null);
  const scope = useRef({ enabled, pageUrl });
  scope.current = { enabled, pageUrl };
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearWatchdog = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);

  const commit = useCallback((next: QualityDialogState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const release = useCallback((): boolean => {
    const item = stateRef.current;
    if (!item) return false;
    stateRef.current = null;
    clearWatchdog();
    void sendSiteCommand({ cmd: 'closeQuality', sessionId: item.sessionId });
    return true;
  }, [clearWatchdog]);

  const dismiss = useCallback((): boolean => {
    const wasVisible = scope.current.enabled && stateRef.current?.pageUrl === scope.current.pageUrl;
    if (!release()) return false;
    setState(null);
    return wasVisible;
  }, [release]);

  useEffect(() => () => { release(); }, [release]);
  useEffect(() => {
    const item = stateRef.current;
    if (item && (!enabled || pageUrl !== item.pageUrl)) dismiss();
  }, [enabled, pageUrl, dismiss]);

  useEffect(() => onEvent((event) => {
    const item = stateRef.current;
    if (!item || !scope.current.enabled || scope.current.pageUrl !== item.pageUrl) return;
    const next = applyQualityEvent(item, event);
    if (next === item) return;
    if (item.status === 'checking' || (item.pending && !next.pending)) clearWatchdog();
    commit(next);
  }), [onEvent, clearWatchdog, commit]);

  const retry = useCallback(() => {
    const current = scope.current;
    if (!current.enabled || stateRef.current?.pending) return;
    clearWatchdog();
    const item = createQualityDialog(++nextId, current.pageUrl);
    commit(item);
    timer.current = setTimeout(() => {
      if (stateRef.current === item) commit({ ...item, status: 'timeout' });
    }, PROBE_TIMEOUT_MS);
    void sendSiteCommand({ cmd: 'probeQuality', sessionId: item.sessionId, href: current.pageUrl });
  }, [clearWatchdog, commit]);

  const show = useCallback(() => {
    if (!stateRef.current) retry();
  }, [retry]);

  const select = useCallback((id: string) => {
    const item = stateRef.current;
    if (!scope.current.enabled || !item || scope.current.pageUrl !== item.pageUrl ||
      item.status !== 'ready' || item.pending || item.selected === id) return;
    const option = item.options.find((candidate) => candidate.id === id);
    if (!option) return;
    clearWatchdog();
    const pending = { ...option, requestId: ++nextId };
    commit({ ...item, pending, feedback: null });
    timer.current = setTimeout(() => {
      const current = stateRef.current;
      if (current?.pending?.requestId === pending.requestId) {
        commit({ ...current, pending: null, feedback: { ...pending, outcome: 'unconfirmed' } });
      }
    }, SELECT_TIMEOUT_MS);
    void sendSiteCommand({ cmd: 'setQuality', sessionId: item.sessionId, requestId: pending.requestId, id });
  }, [clearWatchdog, commit]);

  const visible = enabled && state?.pageUrl === pageUrl ? state : null;
  return { enabled, open: visible !== null, state: visible, show, dismiss, retry, select };
}
