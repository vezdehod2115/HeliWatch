import { useEffect, useState } from 'react';
import { Icon } from '../../app/icons';
import { useChatStore } from '../../stores/chat';
import { formatPipUptime, pipMessageLine } from './pipState';

interface PipLayerProps {
  micOn: boolean;
  /** Время в комнате — счётчик заодно доказывает, что таймеры WebView живы. */
  startedAt: number;
}

/**
 * Компактный слой PiP: видео остаётся (сайт — нативный WebView, файл — React),
 * поверх снизу только строка сообщения, состояние микрофона и время в комнате.
 *
 * Панели, чат и адресная строка в PiP не рендерятся: касания там всё равно
 * гасит контейнер, а окно должно показывать видео.
 */
export function PipLayer({ micOn, startedAt }: PipLayerProps) {
  const message = useChatStore((state) => pipMessageLine(state.messages.at(-1)));
  const [uptime, setUptime] = useState(() => formatPipUptime(Date.now() - startedAt));

  useEffect(() => {
    let timer: number | undefined;
    const tick = () => {
      window.clearTimeout(timer);
      if (document.visibilityState === 'hidden') return;
      const elapsed = Math.max(0, Date.now() - startedAt);
      setUptime(formatPipUptime(elapsed));
      timer = window.setTimeout(tick, 1000 - (elapsed % 1000));
    };
    document.addEventListener('visibilitychange', tick);
    tick();
    return () => {
      document.removeEventListener('visibilitychange', tick);
      window.clearTimeout(timer);
    };
  }, [startedAt]);

  return (
    <div className="hw-pipline" data-hw-region="pip-line" aria-hidden="true">
      <span className={`hw-pipline-mic${micOn ? ' is-on' : ''}`}>
        <Icon name={micOn ? 'mic' : 'mic-off'} size={14} />
      </span>
      <span className="hw-pipline-text">{message}</span>
      <span className="hw-pipline-time">{uptime}</span>
    </div>
  );
}
