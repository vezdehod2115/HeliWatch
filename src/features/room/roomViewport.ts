/** Keep the whole room inside the visible WebView when the keyboard resizes or pans it. */
export function observeRoomViewport(element: HTMLElement): () => void {
  const doc = element.ownerDocument;
  const view = doc.defaultView;
  if (!view) return () => undefined;
  const viewport = view.visualViewport;
  let baseline = viewport?.height ?? view.innerHeight;
  let width = view.innerWidth;
  let request: number | null = null;

  const update = (): void => {
    request = null;
    // Pinch zoom should retain normal browser panning.
    if (viewport && Math.abs(viewport.scale - 1) > 0.01) return;
    const height = viewport?.height ?? view.innerHeight;
    if (Math.abs(view.innerWidth - width) > 100) {
      baseline = height;
      width = view.innerWidth;
    }
    baseline = Math.max(baseline, height);
    const typing = doc.activeElement?.matches('.hw-chatinput') ?? false;
    const values = {
      '--hw-room-height': `${height}px`,
      '--hw-room-top': `${viewport?.offsetTop ?? 0}px`,
    };
    for (const [name, value] of Object.entries(values)) {
      if (element.style.getPropertyValue(name) !== value) element.style.setProperty(name, value);
    }
    const keyboard = typing && baseline - height > 100;
    if (element.hasAttribute('data-hw-keyboard') !== keyboard) {
      element.toggleAttribute('data-hw-keyboard', keyboard);
    }
  };
  const schedule = (): void => {
    if (request === null) request = view.requestAnimationFrame(update);
  };

  update();
  view.addEventListener('resize', schedule);
  viewport?.addEventListener('resize', schedule);
  viewport?.addEventListener('scroll', schedule);
  doc.addEventListener('focusin', schedule);
  doc.addEventListener('focusout', schedule);
  return () => {
    if (request !== null) view.cancelAnimationFrame(request);
    view.removeEventListener('resize', schedule);
    viewport?.removeEventListener('resize', schedule);
    viewport?.removeEventListener('scroll', schedule);
    doc.removeEventListener('focusin', schedule);
    doc.removeEventListener('focusout', schedule);
    element.style.removeProperty('--hw-room-height');
    element.style.removeProperty('--hw-room-top');
    element.removeAttribute('data-hw-keyboard');
  };
}
