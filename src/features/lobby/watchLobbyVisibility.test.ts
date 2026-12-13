import { describe, expect, it, vi } from 'vitest';
import { watchLobbyVisibility } from './watchLobbyVisibility';

describe('видимость поиска на главной', () => {
  it('учитывает начальную видимость и передаёт только реальные переходы', () => {
    const page = Object.assign(new EventTarget(), { hidden: true });
    const subscribe = vi.spyOn(page, 'addEventListener');
    const unsubscribe = vi.spyOn(page, 'removeEventListener');
    const onChange = vi.fn();
    const stop = watchLobbyVisibility(page, onChange);
    const setHidden = (hidden: boolean) => {
      page.hidden = hidden;
      page.dispatchEvent(new Event('visibilitychange'));
    };

    setHidden(true);
    setHidden(false);
    setHidden(false);
    setHidden(true);
    expect(onChange.mock.calls).toEqual([[false], [true], [false]]);
    expect(subscribe).toHaveBeenCalledTimes(1);
    stop();
    expect(unsubscribe.mock.calls).toEqual(subscribe.mock.calls);
    setHidden(false);
    expect(onChange).toHaveBeenCalledTimes(3);
  });
});
