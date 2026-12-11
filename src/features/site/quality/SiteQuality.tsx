import { useEffect, useId, useRef } from 'react';
import { Icon } from '../../../app/icons';
import type { QualityDialogState } from './qualityState';
import type { SiteQualityController } from './useSiteQuality';
import './SiteQuality.css';

export function SiteQualityButton({ onOpen }: { onOpen: () => void }) {
  return (
    <button
      type="button"
      className="hw-quality-trigger"
      aria-label="Качество видео"
      aria-haspopup="dialog"
      onClick={(event) => {
        event.stopPropagation();
        onOpen();
      }}
    >
      <Icon name="settings" size={15} />
      Качество
    </button>
  );
}

function help(state: QualityDialogState): string {
  switch (state.status) {
    case 'checking':
      return 'Проверяем варианты, которые сообщает плеер…';
    case 'stale':
      return 'Видео или страница изменились. Проверьте доступные варианты ещё раз.';
    case 'timeout':
      return 'HeliWatch не получил ответ от плеера. Попробуйте ещё раз.';
    case 'unsupported':
      return state.provider === 'youtube'
        ? 'HeliWatch не может изменить качество этого видео в окне YouTube. Выберите качество в настройках самого YouTube в приложении или браузере, если этот пункт доступен.'
        : 'Плеер не предоставил HeliWatch варианты качества. У файла или потока с одним вариантом качество изменить нельзя.';
    default:
      if (state.pending) return `Проверяем «${state.pending.label}»…`;
      if (!state.feedback) return '';
      switch (state.feedback.outcome) {
        case 'selected':
          return `Плеер подтвердил режим «${state.feedback.label}».`;
        case 'playing':
          return `Плеер перешёл на ${state.feedback.label}.`;
        case 'rejected':
          return `Плеер не принял вариант «${state.feedback.label}».`;
        case 'unconfirmed':
          return `Плеер не подтвердил «${state.feedback.label}». Качество могло не измениться.`;
      }
  }
}

/** Shared by the player submenu and the standalone quality dialog. */
export function SiteQualityOptions({ controller }: { controller: SiteQualityController }) {
  const { state, retry, select } = controller;
  if (!state) return null;
  const message = help(state);
  const current = state.options.find(({ id }) => id === state.current)?.label;
  const retryable = state.status === 'stale' || state.status === 'unsupported' || state.status === 'timeout';
  return <>
    <p className="hw-quality-note">{controller.shared
      ? controller.canSelect === false ? 'Общее качество выбирает хост комнаты.' : 'Выбор применяется у всех участников комнаты, если их плеер поддерживает этот режим.'
      : 'Только на вашем устройстве. Выбор не меняет качество у других участников.'}</p>
    {current && <p className="hw-quality-current">Сейчас в плеере: <strong>{current}</strong></p>}
    {state.status === 'ready' && (
      <ul className="hw-quality-options" aria-label="Доступное качество видео">
        {state.options.map(({ id, label }) => (
          <li key={id}>
            <button type="button" className="hw-quality-option"
              aria-pressed={state.selected === id} aria-disabled={state.pending !== null || controller.canSelect === false}
              onClick={() => { if (!state.pending && controller.canSelect !== false) select(id); }}>
              <span>{label}</span>
              {state.selected === id && <span className="hw-quality-tag">Выбрано</span>}
            </button>
          </li>
        ))}
      </ul>
    )}
    <div className="hw-quality-status" role="status">{message}</div>
    {retryable && <button type="button" className="hw-quality-retry" onClick={retry}>
      <Icon name="reload" size={16} /> Проверить ещё раз
    </button>}
  </>;
}

export function SiteQualityDialog({ controller }: { controller: SiteQualityController }) {
  const { state, dismiss } = controller;
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const visible = controller.open && !!state;
  useEffect(() => {
    if (!visible) return;
    const previous = document.activeElement;
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [visible]);

  if (!visible || !state) return null;
  return (
    <div
      className="hw-modal hw-quality"
      data-hw-region="site-quality"
      data-hw-block
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) dismiss();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          dismiss();
        } else if (event.key === 'Tab') {
          const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('button');
          const first = buttons[0];
          const last = buttons[buttons.length - 1];
          if (event.shiftKey && event.target === first) {
            event.preventDefault();
            last?.focus();
          } else if (!event.shiftKey && event.target === last) {
            event.preventDefault();
            first?.focus();
          }
        }
      }}
    >
      <div className="hw-modal-card hw-quality-card">
        <header className="hw-modal-head">
          <Icon name="settings" size={18} />
          <h2 id={titleId}>Качество видео</h2>
          <button ref={closeRef} type="button" className="hw-iconbtn" onClick={dismiss} aria-label="Закрыть выбор качества">
            <Icon name="close" size={18} />
          </button>
        </header>
        <SiteQualityOptions controller={controller} />
      </div>
    </div>
  );
}
