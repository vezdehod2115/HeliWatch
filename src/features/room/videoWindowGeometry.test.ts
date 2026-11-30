import { describe, expect, it, vi } from 'vitest';
import { observeVideoWindow, siteWindowRect } from './videoWindowGeometry';

function fixture() {
  type Box = {
    parentElement: Box | null;
    children: Box[];
    position: string;
  };
  const makeBox = (parentElement: Box | null = null, position = 'static'): Box => {
    const box = { parentElement, children: [], position };
    parentElement?.children.push(box);
    return box;
  };
  const root = makeBox();
  const room = makeBox(root);
  const header = makeBox(room);
  const stage = makeBox(room);
  const backdrop = makeBox(room, 'absolute');
  const player = makeBox(stage);
  const controls = makeBox(player);
  const resizeTargets = new Set<Box>();
  const mutationTargets = new Map<Box, MutationObserverInit>();
  let onResize: () => void;
  let onMutation: (records: Pick<MutationRecord, 'type'>[]) => void;
  let frameNumber = 0;
  const frames = new Map<number, FrameRequestCallback>();
  const view = Object.assign(new EventTarget(), {
    visualViewport: new EventTarget(),
    ResizeObserver: class {
      constructor(callback: () => void) { onResize = callback; }
      observe(element: Box) { resizeTargets.add(element); }
      unobserve(element: Box) { resizeTargets.delete(element); }
      disconnect() { resizeTargets.clear(); }
    },
    MutationObserver: class {
      constructor(callback: typeof onMutation) { onMutation = callback; }
      observe(element: Box, options: MutationObserverInit) { mutationTargets.set(element, options); }
      disconnect() { mutationTargets.clear(); }
    },
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      frames.set(++frameNumber, callback);
      return frameNumber;
    },
    cancelAnimationFrame: (id: number) => frames.delete(id),
    getComputedStyle: (box: Box) => ({ position: box.position }),
  });
  const doc = Object.assign(new EventTarget(), { defaultView: view });
  const rect = { left: 10, top: 100, width: 300, height: 170 };
  const getRect = vi.fn(() => rect);
  const element = Object.assign(player, {
    isConnected: true,
    ownerDocument: doc,
    getBoundingClientRect: getRect,
  }) as unknown as HTMLElement;
  return {
    backdrop, room, stage, header, controls, element, rect, view, getRect, frames, resizeTargets,
    addSibling: () => makeBox(room),
    mutate: (target: Box, type: 'childList' | 'attributes', attribute = 'class') => {
      const options = mutationTargets.get(target);
      if (type === 'childList' ? options?.childList : options?.attributeFilter?.includes(attribute)) {
        onMutation([{ type }]);
      }
    },
    resize: (target: Box) => { if (resizeTargets.has(target)) onResize(); },
    flush: () => {
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback(0);
    },
  };
}

describe('video window geometry', () => {
  it('tracks position-only shifts from new or resized siblings without watching controls or the backdrop', () => {
    const f = fixture();
    const report = vi.fn();
    const stop = observeVideoWindow(f.element, report);
    expect(report).toHaveBeenLastCalledWith({ x: 10, y: 100, w: 300, h: 170 });
    expect(f.resizeTargets.has(f.backdrop)).toBe(false);

    const joinPrompt = f.addSibling();
    f.rect.top = 133; // Neither the video nor stage changed size.
    f.mutate(f.room, 'childList');
    f.mutate(f.stage, 'attributes');
    f.view.visualViewport.dispatchEvent(new Event('scroll'));
    expect(f.frames.size).toBe(1);
    f.flush();
    expect(report).toHaveBeenLastCalledWith({ x: 10, y: 133, w: 300, h: 170 });
    expect(f.resizeTargets.has(joinPrompt)).toBe(true);
    expect(f.getRect).toHaveBeenCalledTimes(2);

    f.rect.top = 163;
    f.resize(joinPrompt); // Existing prompt wraps; there is no childList change.
    f.flush();
    expect(report).toHaveBeenLastCalledWith({ x: 10, y: 163, w: 300, h: 170 });

    f.rect.top = 177;
    f.mutate(f.header, 'attributes'); // Margin changed without altering the header's border-box size.
    f.flush();
    expect(report).toHaveBeenLastCalledWith({ x: 10, y: 177, w: 300, h: 170 });
    f.mutate(f.controls, 'attributes', 'style');
    f.resize(f.backdrop);
    expect(f.frames.size).toBe(0);
    stop();
  });

  it('cancels an old layout on unmount and measures fresh on remount or collapse', () => {
    const f = fixture();
    const report = vi.fn();
    const stop = observeVideoWindow(f.element, report);
    f.view.dispatchEvent(new Event('resize'));
    expect(f.frames.size).toBe(1);
    stop(); // The search/PiP screen unmounts the room's window.
    f.view.dispatchEvent(new Event('resize'));
    f.flush();
    expect(report).toHaveBeenCalledOnce();

    Object.assign(f.rect, { left: 0, top: 0, width: 800, height: 430 });
    const stopNext = observeVideoWindow(f.element, report);
    expect(report).toHaveBeenLastCalledWith({ x: 0, y: 0, w: 800, h: 430 });
    f.rect.height = 0;
    f.view.dispatchEvent(new Event('resize'));
    f.flush();
    expect(report).toHaveBeenLastCalledWith(null);
    stopNext();
  });

  it('maps React visual coordinates to the common physical clip without changing the backdrop rect', () => {
    const rect = { x: 20, y: 40, w: 200, h: 120 };
    expect(siteWindowRect(rect, 2, { offsetLeft: 8, offsetTop: 15, scale: 1.5 }))
      .toEqual({ x: 12, y: 25, w: 200, h: 120, dpr: 3 });
    expect(siteWindowRect(rect, 2)).toEqual({ ...rect, dpr: 2 });
    expect(rect).toEqual({ x: 20, y: 40, w: 200, h: 120 });
  });
});
