import { useEffect, useRef } from 'react';
import { Icon } from '../../app/icons';
import type { QueueItem } from '../../net/protocol';
import './RoomQueue.css';

interface RoomQueueProps {
  open: boolean;
  items: QueueItem[];
  activeIndex: number;
  canEdit: boolean;
  canAddCurrent: boolean;
  onClose: () => void;
  onPlay: (index: number) => void;
  onRemove: (index: number) => void;
  onAddCurrent: () => void;
  onClear: () => void;
}

function displayUrl(url: string): string {
  return url.replace(/^https?:\/\//, '').replace(/\/$/, '');
}

/**
 * Очередь видео комнаты (этап 8): общий список ссылок, который ведёт хост.
 * Гость видит те же элементы, но не может их менять.
 */
export function RoomQueue({
  open,
  items,
  activeIndex,
  canEdit,
  canAddCurrent,
  onClose,
  onPlay,
  onRemove,
  onAddCurrent,
  onClear,
}: RoomQueueProps) {
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [open]);

  if (!open) {
    return null;
  }

  return (
    <div
      className="hw-modal hw-queue"
      role="dialog"
      aria-modal="true"
      aria-label="Очередь видео"
      data-hw-region="queue"
      data-hw-block
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        } else if (event.key === 'Tab') {
          const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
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
      <div className="hw-modal-card hw-queue-card">
        <header className="hw-modal-head">
          <Icon name="list" size={18} />
          <h2>Очередь видео</h2>
          <span className="hw-moderation-count">{items.length}</span>
          <button
            ref={closeRef}
            type="button"
            className="hw-iconbtn"
            onClick={onClose}
            aria-label="Закрыть очередь"
          >
            <Icon name="close" size={18} />
          </button>
        </header>

        {items.length === 0 ? (
          <div className="hw-queue-empty">
            <span className="hw-chatempty-icon"><Icon name="list" size={26} /></span>
            <strong>Что посмотрим дальше?</strong>
            <p className="hw-note">
              {canEdit
                ? 'Добавляйте видео из поиска — они будут ждать здесь своей очереди.'
                : 'Хост добавит сюда следующие видео.'}
            </p>
          </div>
        ) : (
          <ul className="hw-queue-list">
            {items.map((item, itemIndex) => {
              const active = itemIndex === activeIndex;
              const row = (
                <>
                  <span className="hw-queue-index">
                    {active ? <Icon name="play" size={13} /> : itemIndex + 1}
                  </span>
                  <span className="hw-queue-text">
                    <strong>{item.title}</strong>
                    <small>{displayUrl(item.url)}</small>
                  </span>
                </>
              );
              return (
                <li
                  key={`${item.url}:${itemIndex}`}
                  className={`hw-queue-row${active ? ' is-active' : ''}`}
                  aria-current={active ? 'true' : undefined}
                >
                  {canEdit ? (
                    <button
                      type="button"
                      className="hw-queue-main"
                      onClick={() => onPlay(itemIndex)}
                      aria-label={`Смотреть ${item.title}`}
                    >
                      {row}
                    </button>
                  ) : <div className="hw-queue-main">{row}</div>}
                  {canEdit ? (
                    <button
                      type="button"
                      className="hw-iconbtn hw-iconbtn--small"
                      onClick={() => onRemove(itemIndex)}
                      aria-label={`Убрать ${item.title} из очереди`}
                    >
                      <Icon name="trash" size={16} />
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}

        {canEdit ? (
          <div className="hw-queue-actions">
            <button
              type="button"
              className="hw-primary hw-primary--compact"
              onClick={onAddCurrent}
              disabled={!canAddCurrent}
            >
              <Icon name="plus" size={16} /> Добавить текущее видео
            </button>
            {items.length > 0 ? (
              <button type="button" className="hw-ghost" onClick={onClear}>
                Очистить
              </button>
            ) : null}
          </div>
        ) : (
          <p className="hw-note">Очередью управляет хост комнаты.</p>
        )}
      </div>
    </div>
  );
}
