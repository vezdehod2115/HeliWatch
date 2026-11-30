import { describe, expect, it, vi } from 'vitest';
import { connectTrystero } from './trystero';

const { joinRoom } = vi.hoisted(() => ({ joinRoom: vi.fn() }));
vi.mock('trystero/nostr', () => ({ joinRoom, selfId: 'self', getRelaySockets: () => ({}) }));

function audioTrack(): MediaStreamTrack {
  return { kind: 'audio', enabled: true, readyState: 'live' } as MediaStreamTrack;
}

function microphone() {
  const track = audioTrack();
  const stream = { getAudioTracks: () => [track], getVideoTracks: () => [] } as unknown as MediaStream;
  return { stream, track };
}

function senderFor(initial: MediaStreamTrack) {
  const sender = {
    track: initial as MediaStreamTrack | null,
    replaceTrack: vi.fn(async (next: MediaStreamTrack | null) => { sender.track = next; }),
  };
  return sender;
}

function fakeRoom(micTrack: MediaStreamTrack) {
  const screenSender = senderFor(audioTrack());
  const micSender = senderFor(micTrack);
  const senders = [screenSender];
  const peers = { allowed: { getSenders: () => senders }, waiting: { getSenders: () => [screenSender] } };
  let finishAttach!: () => void;
  const room = {
    onPeerJoin: null as ((peerId: string) => void) | null,
    onPeerLeave: null as ((peerId: string) => void) | null,
    makeAction: () => ({ send: vi.fn(async () => undefined), onMessage: null }),
    getPeers: () => peers,
    addStream: vi.fn(() => [new Promise<void>((resolve) => {
      finishAttach = () => {
        senders.push(micSender);
        resolve();
      };
    })]),
    removeStream: vi.fn(),
    leave: vi.fn(async () => undefined),
  };
  joinRoom.mockReturnValue(room);
  return { room, peers, screenSender, micSender, finishAttach: () => finishAttach() };
}

async function finishAdding(finishAttach: () => void): Promise<void> {
  finishAttach();
  // Promise.all trystero.addStream и его callback в Channel — два микротика.
  await Promise.resolve();
  await Promise.resolve();
}

describe('Trystero: отправка микрофона', () => {
  it('назначает голос адресно и не глушит аудио видео, пока sender микрофона ещё нет', async () => {
    const { stream, track } = microphone();
    const { room, screenSender, micSender, finishAttach } = fakeRoom(track);
    const channel = await connectTrystero('nostr', 'test');
    const onPeerJoin = vi.fn();
    channel.onPeerJoin = onPeerJoin;
    channel.addVoiceStream?.(stream, 'allowed');
    channel.addVoiceStream?.(stream, 'allowed');
    room.onPeerJoin?.('waiting');
    expect(onPeerJoin).toHaveBeenCalledExactlyOnceWith('waiting');
    expect(room.addStream).toHaveBeenCalledExactlyOnceWith(stream, {
      target: 'allowed', metadata: { kind: 'voice' },
    });

    channel.setMicMuted?.(track, true);
    expect(track.enabled).toBe(false);
    expect(screenSender.replaceTrack).not.toHaveBeenCalled();
    await finishAdding(finishAttach);
    expect(micSender.replaceTrack).toHaveBeenCalledExactlyOnceWith(null);
    channel.setMicMuted?.(track, false);
    expect(track.enabled).toBe(true);
    expect(micSender.replaceTrack).toHaveBeenLastCalledWith(track);
    expect(screenSender.replaceTrack).not.toHaveBeenCalled();
    expect(room.addStream).toHaveBeenCalledOnce();
  });

  it('снимает только микрофон, даже если addStream завершился после отзыва доступа', async () => {
    const { stream, track } = microphone();
    const { room, screenSender, micSender, finishAttach } = fakeRoom(track);
    const channel = await connectTrystero('nostr', 'test');
    channel.addVoiceStream?.(stream, 'allowed');
    channel.removeVoiceStream?.('allowed');
    await finishAdding(finishAttach);
    expect(room.removeStream).toHaveBeenLastCalledWith(stream, { target: 'allowed' });
    expect(micSender.replaceTrack).toHaveBeenCalledExactlyOnceWith(null);
    channel.setMicMuted?.(track, false);
    expect(micSender.replaceTrack).toHaveBeenCalledTimes(1);
    expect(screenSender.replaceTrack).not.toHaveBeenCalled();
  });

  it('не отправляет видео и его звук как голосовой поток', async () => {
    const { track } = microphone();
    const { room } = fakeRoom(track);
    const channel = await connectTrystero('nostr', 'test');
    const screen = {
      getAudioTracks: () => [track],
      getVideoTracks: () => [{ kind: 'video' }],
    } as unknown as MediaStream;
    channel.addVoiceStream?.(screen, 'allowed');
    expect(room.addStream).not.toHaveBeenCalled();
  });

  it('не использует кешированный sender из предыдущего соединения того же пира', async () => {
    const { stream, track } = microphone();
    const { peers, screenSender, micSender, finishAttach } = fakeRoom(track);
    const channel = await connectTrystero('nostr', 'test');
    channel.addVoiceStream?.(stream, 'allowed');
    await finishAdding(finishAttach);
    channel.setMicMuted?.(track, true);
    const nextScreen = senderFor(audioTrack());
    peers.allowed = { getSenders: () => [nextScreen] };
    channel.setMicMuted?.(track, false);
    expect(micSender.replaceTrack).toHaveBeenCalledExactlyOnceWith(null);
    expect(screenSender.replaceTrack).not.toHaveBeenCalled();
    expect(nextScreen.replaceTrack).not.toHaveBeenCalled();
  });
});