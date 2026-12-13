import { useEffect, useEffectEvent, useRef } from 'react';
import type { PlaybackPosition } from '../../app/playbackPosition';
import { startSession, updateSession } from '../../native/service';
import { useChatStore } from '../../stores/chat';
import { useRoomStore } from '../../stores/room';
import { pipMessageLine, sessionPayload, sessionPositionKey, sessionSignature, sessionTimeMs, type SessionPayloadInput } from '../pip/pipState';

export function useRoomMediaSession(
  code: string,
  position: PlaybackPosition | null,
  buildInput: () => SessionPayloadInput | null,
  notify: (error: string) => void,
) {
  const startedAt = useRef(Date.now());
  const started = useRef(false);
  const signature = useRef('');
  const lastPosition = useRef(0);
  const playback = useRef({ playing: false, durationMs: 0, hasMedia: false });
  const lastMessage = useRef('');

  const publish = useEffectEvent(() => {
    const room = useRoomStore.getState();
    if (room.code !== code || room.phase === 'closed' || room.phase === 'error' ||
        (!started.current && room.phase !== 'joined')) return;
    const media = buildInput();
    if (!media) return;
    const input = { ...media, message: pipMessageLine(useChatStore.getState().messages.at(-1)) };
    lastMessage.current = input.message;
    const payload = sessionPayload(input);
    playback.current = payload;
    lastPosition.current = sessionPositionKey(payload);
    const nextSignature = sessionSignature(payload);
    if (signature.current === nextSignature) return;
    signature.current = nextSignature;
    if (started.current) {
      void updateSession(input);
    } else {
      started.current = true;
      startedAt.current = Date.now();
      void startSession(input).then((result) => {
        if (!result.ok && result.error) notify(result.error);
      });
    }
  });

  useEffect(() => {
    const unsubscribeClock = position?.subscribe((time) => {
      const { hasMedia, playing, durationMs } = playback.current;
      if (!hasMedia) return;
      const positionMs = sessionTimeMs(time);
      const nextPosition = sessionPositionKey({
        playing,
        positionMs: durationMs > 0 ? Math.min(positionMs, durationMs) : positionMs,
      });
      if (nextPosition !== lastPosition.current) publish();
    });
    const unsubscribeChat = useChatStore.subscribe((current, previous) => {
      const message = current.messages.at(-1);
      if (message !== previous.messages.at(-1) && pipMessageLine(message) !== lastMessage.current) publish();
    });
    return () => {
      unsubscribeClock?.();
      unsubscribeChat();
    };
  }, [position]);

  useEffect(() => { publish(); }, [position, buildInput]);

  return startedAt;
}
