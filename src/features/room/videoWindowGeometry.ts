export interface VideoWindowRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const LAYOUT_ATTRIBUTES = ['class', 'style', 'hidden'];
const SETTLED_EVENTS = ['transitionend', 'transitioncancel', 'animationend', 'animationcancel'];

/** Track the box's position as well as its size, without observing its controls/chat subtree. */
export function observeVideoWindow(
  element: HTMLElement,
  onRect: (rect: VideoWindowRect | null) => void,
): () => void {
  const doc = element.ownerDocument;
  const view = doc.defaultView;
  if (!view) return () => undefined;
  const viewport = view.visualViewport;
  let stopped = false;
  let request: number | null = null;
  let targetsDirty = false;

  const report = (): void => {
    const { left: x, top: y, width: w, height: h } = element.getBoundingClientRect();
    onRect(element.isConnected && [x, y, w, h].every(Number.isFinite) && w >= 2 && h >= 2
      ? { x, y, w, h } : null);
  };
  const schedule = (): void => {
    if (stopped || request !== null) return;
    request = view.requestAnimationFrame(() => {
      request = null;
      if (stopped) return;
      if (targetsDirty) {
        targetsDirty = false;
        observeLayout();
      }
      report();
    });
  };

  let sizeTargets = new Set<Element>();
  const resize = typeof view.ResizeObserver === 'function' ? new view.ResizeObserver(schedule) : null;
  const mutation = typeof view.MutationObserver === 'function' ? new view.MutationObserver((records) => {
    if (stopped) return;
    if (records.some((record) => record.type === 'childList')) targetsDirty = true;
    schedule();
  }) : null;
  const observeLayout = (): void => {
    const next = new Set<Element>();
    mutation?.disconnect();
    for (let node: Element | null = element; node; node = node.parentElement) {
      next.add(node);
      mutation?.observe(node, {
        attributes: true,
        attributeFilter: LAYOUT_ATTRIBUTES,
        childList: node !== element,
      });
      // A header/join prompt can change height without resizing either the video or the stage.
      for (const peer of node.parentElement?.children ?? []) {
        if (peer === node) continue;
        const position = view.getComputedStyle(peer).position;
        if (position === 'absolute' || position === 'fixed') continue;
        next.add(peer);
        mutation?.observe(peer, { attributes: true, attributeFilter: LAYOUT_ATTRIBUTES });
      }
    }
    for (const node of sizeTargets) if (!next.has(node)) resize?.unobserve(node);
    for (const node of next) if (!sizeTargets.has(node)) resize?.observe(node);
    sizeTargets = next;
  };
  const onSettled = (event: Event): void => {
    if (sizeTargets.has(event.target as Element)) schedule();
  };

  observeLayout();
  view.addEventListener('resize', schedule);
  view.addEventListener('orientationchange', schedule);
  view.addEventListener('scroll', schedule, true);
  viewport?.addEventListener('resize', schedule);
  viewport?.addEventListener('scroll', schedule);
  for (const event of SETTLED_EVENTS) doc.addEventListener(event, onSettled, true);
  void doc.fonts?.ready.then(schedule);
  report();

  return () => {
    stopped = true;
    if (request !== null) view.cancelAnimationFrame(request);
    resize?.disconnect();
    mutation?.disconnect();
    view.removeEventListener('resize', schedule);
    view.removeEventListener('orientationchange', schedule);
    view.removeEventListener('scroll', schedule, true);
    viewport?.removeEventListener('resize', schedule);
    viewport?.removeEventListener('scroll', schedule);
    for (const event of SETTLED_EVENTS) doc.removeEventListener(event, onSettled, true);
  };
}

/** Convert React's layout-viewport rect to the actual WebView viewport for the native clip/site hook. */
export function siteWindowRect(
  rect: VideoWindowRect,
  devicePixelRatio: number,
  viewport?: Pick<VisualViewport, 'offsetLeft' | 'offsetTop' | 'scale'> | null,
): VideoWindowRect & { dpr: number } {
  return {
    ...rect,
    x: rect.x - (viewport?.offsetLeft ?? 0),
    y: rect.y - (viewport?.offsetTop ?? 0),
    dpr: (devicePixelRatio || 1) * (viewport?.scale || 1),
  };
}
