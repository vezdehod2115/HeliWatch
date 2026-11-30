type AudioOutput = Pick<HTMLAudioElement, 'srcObject' | 'play' | 'pause'>;

/** Привязка одного потока. Если autoplay запрещён, пробуем на жесте. */
export function bindRemotePlayback(audio: AudioOutput, stream: MediaStream, gestures: EventTarget): () => void {
  let disposed = false;
  let playPending = false;
  let listening = false;

  function stopListening(): void {
    if (!listening) return;
    listening = false;
    gestures.removeEventListener('pointerup', play, true);
    gestures.removeEventListener('keydown', play, true);
  }

  function play(): void {
    if (disposed || playPending) return;
    playPending = true;
    void audio.play().then(() => {
      playPending = false;
      stopListening();
    }, (error: unknown) => {
      playPending = false;
      if (disposed) return;
      const name = error && typeof error === 'object' && 'name' in error ? error.name : '';
      if (name !== 'NotAllowedError' && name !== 'AbortError') {
        stopListening();
      } else if (!listening) {
        listening = true;
        // Для тача user activation наступает на pointerup, не pointerdown.
        gestures.addEventListener('pointerup', play, true);
        gestures.addEventListener('keydown', play, true);
      }
    });
  }

  audio.srcObject = stream;
  play();
  return () => {
    if (disposed) return;
    disposed = true;
    stopListening();
    audio.pause();
    audio.srcObject = null;
  };
}
