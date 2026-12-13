import { useEffect } from 'react';
import { useChatStore } from '../../stores/chat';

export function useTypingExpiry(enabled: boolean) {
  useEffect(() => enabled ? startTypingExpiry() : undefined, [enabled]);
}

export function startTypingExpiry(store = useChatStore, visibility: Pick<Document,
  'visibilityState' | 'addEventListener' | 'removeEventListener'> = document) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline = Infinity;

  const schedule = () => {
    let next = Infinity;
    if (visibility.visibilityState !== 'hidden') {
      for (const peer of Object.values(store.getState().typing)) next = Math.min(next, peer.until);
    }
    if (next === deadline) return;
    clearTimeout(timer);
    deadline = next;
    if (deadline !== Infinity) {
      timer = setTimeout(() => {
        deadline = Infinity;
        store.getState().pruneTyping();
        schedule();
      }, Math.max(0, deadline - Date.now()));
    }
  };
  const onVisibility = () => {
    if (visibility.visibilityState !== 'hidden') store.getState().pruneTyping();
    schedule();
  };
  const unsubscribe = store.subscribe((state, previous) => {
    if (state.typing !== previous.typing) schedule();
  });
  visibility.addEventListener('visibilitychange', onVisibility);
  onVisibility();
  return () => {
    unsubscribe();
    visibility.removeEventListener('visibilitychange', onVisibility);
    clearTimeout(timer);
  };
}
