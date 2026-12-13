import { useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useRoomStore } from '../../stores/room';
import { roomSnapshot, sameSitePlayer } from './roomSnapshot';
import type { SitePlayer } from '../../net/protocol';

export function useRoomSnapshot() {
  const player = useRef<SitePlayer | undefined>(undefined);
  return useRoomStore(useShallow((state) => {
    const snapshot = roomSnapshot(state);
    if (!sameSitePlayer(player.current, snapshot.sourcePlayer)) player.current = snapshot.sourcePlayer;
    return { ...snapshot, sourcePlayer: player.current };
  }));
}
