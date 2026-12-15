import { useCallback, useEffect, useRef, useState } from 'react';
import { sendSiteCommand } from '../../../native/siteBridge';
import type { SiteEvent } from '../types';
import { applyQualityEvent, createQualityDialog, type QualityDialogState } from './qualityState';
import type { SiteQualityPreference } from '../../../net/protocol';
import { matchSharedQuality, qualityPreference } from './sharedQuality';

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
  shared?: boolean;
  canSelect?: boolean;
}

interface SiteQualityOptions {
  enabled: boolean;
  syncEnabled?: boolean;
  sourceKey?: string;
  pageUrl: string;
  onEvent: (listener: (event: SiteEvent) => void) => () => void;
  shared?: boolean;
  canSelect?: boolean;
  preference?: SiteQualityPreference;
  onSelect?: (preference: SiteQualityPreference) => void;
  onNotice?: (message: string) => void;
}

/** A shared preference is resolved against each device's actual player options. */
export function useSiteQuality({ enabled: available, syncEnabled = available, sourceKey = '', pageUrl, onEvent, shared = false, canSelect = true,
  preference, onSelect, onNotice }: SiteQualityOptions): SiteQualityController {
  const enabled = available && pageUrl.length > 0;
  const active = (available || syncEnabled) && pageUrl.length > 0;
  const [state, setState] = useState<QualityDialogState | null>(null);
  const stateRef = useRef<QualityDialogState | null>(null);
  const [shown, setShown] = useState(false);
  const target = useRef<SiteQualityPreference | undefined>(undefined);
  const callbacks = useRef({ onSelect, onNotice });
  callbacks.current = { onSelect, onNotice };
  const scope = useRef({ enabled: active, pageUrl });
  scope.current = { enabled: active, pageUrl };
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
    setState(null);
    target.current = undefined;
    clearWatchdog();
    void sendSiteCommand({ cmd: 'closeQuality', sessionId: item.sessionId });
    return true;
  }, [clearWatchdog]);

  const dismiss = useCallback((): boolean => {
    const wasVisible = shown && scope.current.enabled && stateRef.current?.pageUrl === scope.current.pageUrl;
    if (!shown) return false;
    setShown(false);
    // Closing the menu must not cancel an outstanding room preference.
    if (target.current === undefined && !stateRef.current?.pending) {
      release();
      setState(null);
    }
    return wasVisible;
  }, [release, shown]);

  useEffect(() => () => { release(); }, [release]);
  useEffect(() => {
    const item = stateRef.current;
    if (item && (!active || pageUrl !== item.pageUrl)) {
      release();
      setState(null);
      setShown(false);
    }
  }, [active, pageUrl, release]);
  useEffect(() => { if (!enabled) setShown(false); }, [enabled]);

  useEffect(() => onEvent((event) => {
    const item = stateRef.current;
    if (!item || !scope.current.enabled || scope.current.pageUrl !== item.pageUrl) return;
    const next = applyQualityEvent(item, event);
    if (next === item) return;
    if (target.current === undefined && (item.status === 'checking' || (item.pending && !next.pending))) clearWatchdog();
    commit(next);
    if (canSelect && shared && target.current === undefined && item.pending && !next.pending &&
      next.feedback?.requestId === item.pending.requestId &&
      (next.feedback.outcome === 'selected' || next.feedback.outcome === 'playing')) {
      const preference = qualityPreference(next.feedback);
      if (preference !== null) callbacks.current.onSelect?.(preference);
    }
    if (target.current !== undefined && next.status === 'ready' && !next.pending) {
      const desired = target.current;
      if (next.feedback) {
        target.current = undefined;
        clearWatchdog();
        if (next.feedback.outcome === 'rejected' || next.feedback.outcome === 'unconfirmed') {
          callbacks.current.onNotice?.('Плеер не подтвердил общее качество комнаты на этом устройстве');
        }
      } else {
        // A local HLS stream may share its height with a higher-bitrate variant.
        const selected = next.options.find((option) => option.id === next.selected);
        const option = selected && qualityPreference(selected) === desired
          ? selected : matchSharedQuality(next.options, desired);
        target.current = undefined;
        if (!option) {
          clearWatchdog();
          callbacks.current.onNotice?.('Выбранное хостом качество недоступно в вашем плеере');
        } else if (next.selected !== option.id) {
          const pending = { ...option, requestId: ++nextId };
          target.current = desired;
          commit({ ...next, pending, feedback: null });
          void sendSiteCommand({ cmd: 'setQuality', sessionId: next.sessionId, requestId: pending.requestId, id: option.id });
        } else clearWatchdog();
      }
    }
  }), [onEvent, clearWatchdog, commit, canSelect, shared]);

  const probe = useCallback((desired?: SiteQualityPreference) => {
    const current = scope.current;
    if (!current.enabled) return;
    release();
    target.current = desired;
    const item = createQualityDialog(++nextId, current.pageUrl);
    commit(item);
    timer.current = setTimeout(() => {
      const current = stateRef.current;
      if (current?.sessionId !== item.sessionId) return;
      target.current = undefined;
      commit({ ...current, pending: null, status: 'timeout' });
      void sendSiteCommand({ cmd: 'closeQuality', sessionId: item.sessionId });
      if (desired !== undefined) callbacks.current.onNotice?.('Не удалось применить общее качество комнаты: плеер не ответил');
    }, desired === undefined ? PROBE_TIMEOUT_MS : 12000);
    void sendSiteCommand({ cmd: 'probeQuality', sessionId: item.sessionId, href: current.pageUrl });
  }, [release, commit]);

  const retry = useCallback(() => {
    if (!stateRef.current?.pending) probe(preference);
  }, [probe, preference]);

  const show = useCallback(() => {
    setShown(true);
    if (!stateRef.current) retry();
  }, [retry]);

  const select = useCallback((id: string) => {
    const item = stateRef.current;
    if (!canSelect || !scope.current.enabled || !item || scope.current.pageUrl !== item.pageUrl ||
      item.status !== 'ready' || item.pending) return;
    const option = item.options.find((candidate) => candidate.id === id);
    if (!option) return;
    const preference = qualityPreference(option);
    if (item.selected === id) {
      if (shared && preference !== null) callbacks.current.onSelect?.(preference);
      return;
    }
    target.current = undefined;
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
  }, [clearWatchdog, commit, canSelect, shared]);

  useEffect(() => {
    if (!syncEnabled || !active || preference === undefined) return;
    probe(preference);
    return () => { release(); };
  }, [active, syncEnabled, preference, pageUrl, sourceKey, release, probe]);

  const visible = shown && enabled && state?.pageUrl === pageUrl ? state : null;
  return { enabled, open: visible !== null, state: visible, show, dismiss, retry, select, shared, canSelect };
}
