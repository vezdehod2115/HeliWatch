import { describe, expect, it } from 'vitest';
import { observeRoomViewport } from './roomViewport';

function fixture(withViewport = true) {
  const frames = new Map<number, FrameRequestCallback>();
  let sequence = 0;
  const viewport = Object.assign(new EventTarget(), { height: 800, offsetTop: 0, scale: 1 });
  const view = Object.assign(new EventTarget(), {
    innerWidth: 360, innerHeight: 800,
    visualViewport: withViewport ? viewport : null,
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      frames.set(++sequence, callback);
      return sequence;
    },
    cancelAnimationFrame: (id: number) => frames.delete(id),
  });
  const doc = Object.assign(new EventTarget(), {
    defaultView: view,
    activeElement: null as { matches: (selector: string) => boolean } | null,
  });
  const styles = new Map<string, string>();
  const attributes = new Set<string>();
  const element = {
    ownerDocument: doc,
    style: {
      getPropertyValue: (name: string) => styles.get(name) ?? '',
      setProperty: (name: string, value: string) => styles.set(name, value),
      removeProperty: (name: string) => styles.delete(name),
    },
    hasAttribute: (name: string) => attributes.has(name),
    toggleAttribute: (name: string, on: boolean) => on ? attributes.add(name) : attributes.delete(name),
    removeAttribute: (name: string) => attributes.delete(name),
  } as unknown as HTMLElement;
  const flush = () => {
    const callbacks = [...frames.values()];
    frames.clear();
    callbacks.forEach((callback) => callback(0));
  };
  const focus = () => {
    doc.activeElement = { matches: (selector) => selector === '.hw-chatinput' };
    doc.dispatchEvent(new Event('focusin'));
  };
  return { element, viewport, view, doc, frames, styles, attributes, flush, focus };
}

describe('room keyboard viewport', () => {
  it('keeps the video and composer in the visible viewport after keyboard resize and browser pan', () => {
    const f = fixture();
    const stop = observeRoomViewport(f.element);
    f.focus();
    f.viewport.height = 430;
    f.viewport.offsetTop = 160;
    f.viewport.dispatchEvent(new Event('resize'));
    f.viewport.dispatchEvent(new Event('scroll'));
    expect(f.frames.size).toBe(1);
    f.flush();
    expect(f.styles.get('--hw-room-height')).toBe('430px');
    expect(f.styles.get('--hw-room-top')).toBe('160px');
    expect(f.attributes.has('data-hw-keyboard')).toBe(true);

    f.viewport.height = 800;
    f.viewport.offsetTop = 0;
    f.viewport.dispatchEvent(new Event('resize'));
    f.flush();
    expect(f.attributes.has('data-hw-keyboard')).toBe(false);
    expect(f.styles.get('--hw-room-height')).toBe('800px');
    stop();
  });

  it('handles adjustResize without VisualViewport and removes listeners on unmount', () => {
    const f = fixture(false);
    const stop = observeRoomViewport(f.element);
    f.focus();
    f.view.innerHeight = 400;
    f.view.dispatchEvent(new Event('resize'));
    f.flush();
    expect(f.styles.get('--hw-room-height')).toBe('400px');
    expect(f.attributes.has('data-hw-keyboard')).toBe(true);
    f.view.dispatchEvent(new Event('resize'));
    stop();
    expect(f.frames.size).toBe(0);
    expect(f.styles.size).toBe(0);
    expect(f.attributes.size).toBe(0);
    f.view.dispatchEvent(new Event('resize'));
    f.doc.dispatchEvent(new Event('focusin'));
    expect(f.frames.size).toBe(0);
  });

  it('does not interpret landscape rotation or pinch zoom as opening the keyboard', () => {
    const f = fixture();
    const stop = observeRoomViewport(f.element);
    f.focus();
    f.view.innerWidth = 800;
    f.viewport.height = 360;
    f.view.dispatchEvent(new Event('resize'));
    f.flush();
    expect(f.attributes.has('data-hw-keyboard')).toBe(false);
    f.viewport.scale = 2;
    f.viewport.height = 180;
    f.viewport.offsetTop = 80;
    f.viewport.dispatchEvent(new Event('resize'));
    f.flush();
    expect(f.styles.get('--hw-room-height')).toBe('360px');
    expect(f.styles.get('--hw-room-top')).toBe('0px');
    stop();
  });
});
