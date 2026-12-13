import { useEffect, useState } from 'react';
import type { SiteController } from '../site/useSiteController';

export function useRoomForeground(onEvent: SiteController['onEvent']) {
  const [appActive, setAppActive] = useState(true);
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || !document.hidden);

  useEffect(() => onEvent((event) => {
    if (event.t === 'app-state' && typeof event.active === 'boolean') setAppActive(event.active);
  }), [onEvent]);

  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', update);
    update();
    return () => document.removeEventListener('visibilitychange', update);
  }, []);

  return appActive && visible;
}
