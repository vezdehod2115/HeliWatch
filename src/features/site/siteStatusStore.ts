import { createStore } from 'zustand';
import { applySiteEvent, sameVideoMetadata } from './applySiteEvent';
import { EMPTY_STATUS, type SiteEvent, type SiteStatus } from './types';

export function createSiteStatusStore() {
  const status = createStore<SiteStatus>(() => EMPTY_STATUS);
  const position = createStore(() => EMPTY_STATUS.video.time);
  let latest = EMPTY_STATUS;

  const update = (reduce: (current: SiteStatus) => SiteStatus, videoSample = false) => {
    const previous = latest;
    const next = reduce(previous);
    if (next === previous) return;
    latest = next;
    // Video samples only change video fields. Other events can change navigation,
    // link, overlay and error state, so keep those events on the metadata path.
    if (!videoSample || !sameVideoMetadata(previous.video, next.video)) status.setState(next, true);
    position.setState(next.video.time, true);
  };

  return {
    status,
    position,
    getStatus: () => latest,
    update: (reduce: (current: SiteStatus) => SiteStatus) => update(reduce),
    receive: (event: SiteEvent, deliver: (event: SiteEvent) => void) => {
      const videoSample = event.t === 'page' && (event.event === 'video' ||
        (typeof event.event === 'string' && event.event.startsWith('remote-')));
      update((current) => applySiteEvent(current, event), videoSample);
      deliver(event);
    },
  };
}
