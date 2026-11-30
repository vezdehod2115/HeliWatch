import { describe, expect, it, vi } from 'vitest';
import { bindRemotePlayback } from './remotePlayback';

function fixture() {
  return {
    audio: {
      srcObject: null as MediaStream | null,
      play: vi.fn(async () => undefined),
      pause: vi.fn(),
    },
    stream: {} as MediaStream,
    gestures: new EventTarget(),
  };
}

describe('воспроизведение входящего голоса', () => {
  it('ждёт pointerup на таче и пробует следующие жесты, пока playback заблокирован', async () => {
    const { audio, stream, gestures } = fixture();
    audio.play.mockRejectedValueOnce(new DOMException('', 'NotAllowedError'))
      .mockRejectedValueOnce(new DOMException('', 'NotAllowedError'));
    const detach = bindRemotePlayback(audio, stream, gestures);
    expect(audio.srcObject).toBe(stream);
    await Promise.resolve();
    gestures.dispatchEvent(new Event('pointerdown'));
    expect(audio.play).toHaveBeenCalledTimes(1);
    gestures.dispatchEvent(new Event('pointerup'));
    await Promise.resolve();
    gestures.dispatchEvent(new Event('keydown'));
    await Promise.resolve();
    expect(audio.play).toHaveBeenCalledTimes(3);
    gestures.dispatchEvent(new Event('pointerup'));
    expect(audio.play).toHaveBeenCalledTimes(3);
    detach();
    expect(audio.pause).toHaveBeenCalledOnce();
    expect(audio.srcObject).toBeNull();
  });

  it('не возобновляет старый поток при отказе play после выхода пира', async () => {
    const { audio, stream, gestures } = fixture();
    let fail!: (error: DOMException) => void;
    audio.play.mockImplementationOnce(() => new Promise<undefined>((_, reject) => { fail = reject; }));
    const detach = bindRemotePlayback(audio, stream, gestures);
    detach();
    fail(new DOMException('', 'AbortError'));
    await Promise.resolve();
    gestures.dispatchEvent(new Event('pointerup'));
    expect(audio.play).toHaveBeenCalledOnce();
    expect(audio.srcObject).toBeNull();
  });
});