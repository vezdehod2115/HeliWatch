import type { SiteEvent } from '../types';

export interface QualityOption {
  id: string;
  label: string;
}

export type QualityOutcome = 'selected' | 'playing' | 'unconfirmed' | 'rejected';

export interface QualityRequest extends QualityOption {
  requestId: number;
}

export interface QualityDialogState {
  sessionId: number;
  pageUrl: string;
  status: 'checking' | 'ready' | 'unsupported' | 'stale' | 'timeout';
  provider: 'youtube' | 'hls' | 'allplay' | 'jwplayer' | 'vk' | 'rutube' | null;
  options: QualityOption[];
  /** Current decoded rendition, distinct from a confirmed quality policy. */
  current: string | null;
  selected: string | null;
  pending: QualityRequest | null;
  feedback: (QualityRequest & { outcome: QualityOutcome }) | null;
}

const record = (data: unknown): data is Record<string, unknown> =>
  typeof data === 'object' && data !== null;

export function createQualityDialog(sessionId: number, pageUrl: string): QualityDialogState {
  return {
    sessionId, pageUrl, status: 'checking', provider: null, options: [],
    current: null, selected: null, pending: null, feedback: null,
  };
}

export function applyQualityEvent(state: QualityDialogState, event: SiteEvent): QualityDialogState {
  if (typeof event.browseId === 'string' || event.t !== 'page' || event.event !== 'quality' ||
    !record(event.data) || event.data.sessionId !== state.sessionId) return state;
  const data = event.data;
  const status = data.status;
  if (status !== 'ready' && status !== 'unsupported' && status !== 'stale') return state;

  const provider = data.provider === 'youtube' || data.provider === 'hls' || data.provider === 'allplay' || data.provider === 'jwplayer' || data.provider === 'vk' || data.provider === 'rutube' ? data.provider : null;
  const options: QualityOption[] = [];
  if (status === 'ready') {
    if (!Array.isArray(data.options)) return state;
    for (const entry of data.options.slice(0, 20)) {
      if (!record(entry) || typeof entry.id !== 'string' || !/^[a-z0-9:_-]{1,64}$/i.test(entry.id) ||
        typeof entry.label !== 'string' || !entry.label.trim() || entry.label.length > 60 ||
        options.some(({ id }) => id === entry.id)) continue;
      options.push({ id: entry.id, label: entry.label });
    }
    if (options.filter(({ id }) => id !== 'auto').length < 2) return state;
  }
  const current = options.find(({ id }) => id !== 'auto' && id === data.current)?.id ?? null;
  const selected = options.find(({ id }) => id === data.selected)?.id ?? null;

  let { pending, feedback } = state;
  const result = data.result;
  if (pending && record(result) && result.requestId === pending.requestId) {
    const outcome = result.outcome;
    if ((outcome === 'selected' && selected === pending.id) ||
      (outcome === 'playing' && current === pending.id) ||
      outcome === 'unconfirmed' || outcome === 'rejected') {
      feedback = { ...pending, outcome };
      pending = null;
    }
  }
  if (status === 'stale' || status === 'unsupported') {
    pending = null;
    feedback = null;
  }
  return { ...state, status, provider, options, current, selected, pending, feedback };
}
