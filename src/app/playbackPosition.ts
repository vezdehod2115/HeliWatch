import { useStore, type StoreApi } from 'zustand';

export type PlaybackPosition = Pick<StoreApi<number>, 'getState' | 'getInitialState' | 'subscribe'>;

export function usePlaybackPosition(position: PlaybackPosition | undefined, enabled: boolean, fallback: number) {
  const source = enabled ? position : undefined;
  return useStore(source ?? fixedPosition, (time) => source ? time : fallback);
}

const fixedPosition: PlaybackPosition = {
  getState: () => 0,
  getInitialState: () => 0,
  subscribe: () => () => undefined,
};
