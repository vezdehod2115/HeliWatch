export function watchLobbyVisibility(
  page: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>,
  onChange: (visible: boolean) => void,
): () => void {
  // На главной Android-контейнер передаёт Chromium видимость окна без подмены.
  let visible: boolean | undefined;
  const update = () => {
    const next = !page.hidden;
    if (next === visible) return;
    visible = next;
    onChange(next);
  };

  page.addEventListener('visibilitychange', update);
  update();
  return () => page.removeEventListener('visibilitychange', update);
}
