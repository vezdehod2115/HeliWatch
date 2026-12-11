const CONTROLS_IDLE_MS = 4200;

/** Один таймер: любое действие продлевает показ, удержание отменяет скрытие. */
export function createPlaybackControlsTimer(onHide: () => void) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const restart = () => {
    cancel();
    timer = setTimeout(() => {
      timer = null;
      onHide();
    }, CONTROLS_IDLE_MS);
  };
  return { cancel, restart };
}
