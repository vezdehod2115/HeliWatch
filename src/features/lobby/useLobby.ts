import { useCallback, useEffect, useRef, useState } from 'react';
import { LobbyClient, type LobbyPhase } from '../../net/lobby';
import { LOBBY_ROOM_ID, type LobbyCard } from '../../net/protocol';
import { connectTrystero, type StrategyId } from '../../net/trystero';
import { listBlocks, pruneBlocks } from '../../db/repo/blocklist';
import { watchLobbyVisibility } from './watchLobbyVisibility';

export interface LobbyView {
  phase: LobbyPhase;
  cards: LobbyCard[];
  error: string | null;
  strategy: string;
  refresh: () => void;
}

const EMPTY: Omit<LobbyView, 'refresh'> = {
  phase: 'connecting',
  cards: [],
  error: null,
  strategy: '',
};

const connectLobby = (strategy: StrategyId) => connectTrystero(strategy, LOBBY_ROOM_ID);

/**
 * Лобби на главной: подключается к `heliwatch-lobby-v1` на время показа
 * главного экрана и отключается при входе в комнату (§4.8).
 */
export function useLobby(): LobbyView {
  const [view, setView] = useState<Omit<LobbyView, 'refresh'>>(EMPTY);
  const refreshRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    let disposed = false;
    let active = false;
    let blockRead: object | null = null;
    let blocked = new Set<string>();
    const client = new LobbyClient({
      connect: connectLobby,
      isBlockedHost: (userId) => blocked.has(userId),
      onEvent: (event) => {
        if (disposed) return;
        if (event.type === 'cards') {
          setView((current) => ({ ...current, cards: event.cards }));
          return;
        }
        if (event.type === 'phase') {
          setView((current) => ({
            ...current,
            phase: event.phase,
            error: event.phase === 'error' ? (event.message ?? current.error) : current.error,
          }));
          return;
        }
        if (event.type === 'strategy') {
          setView((current) => current.strategy === event.strategy ? current : { ...current, strategy: event.strategy });
          return;
        }
        setView((current) => ({ ...current, error: event.message }));
      },
    });

    const start = () => {
      const read = {};
      blockRead = read;
      setView(EMPTY);
      void pruneBlocks()
        .then(() => blockRead === read ? listBlocks() : undefined)
        .then((entries) => {
          if (blockRead !== read || !entries) return;
          blocked = new Set(entries.map((entry) => entry.userId));
          client.refreshCards();
        })
        .catch(() => undefined);
      void client.start();
    };

    const unwatch = watchLobbyVisibility(document, (visible) => {
      active = visible;
      if (active) {
        start();
      } else {
        blockRead = null;
        client.stop();
      }
    });

    refreshRef.current = () => {
      if (!active) return;
      client.stop();
      start();
    };
    return () => {
      disposed = true;
      blockRead = null;
      refreshRef.current = null;
      unwatch();
      client.stop();
    };
  }, []);

  const refresh = useCallback(() => {
    refreshRef.current?.();
  }, []);

  return { ...view, refresh };
}
