import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../app/icons';
import {
  ROOM_LIMIT_MAX,
  ROOM_LIMIT_MIN,
  type MemberInfo,
  type RoomMetaPayload,
  type RoomMode,
} from '../../net/protocol';
import type { RoomPhase } from '../../net/room';
import { ROOM_PHASE_LABELS } from './roomCopy';
import { Avatar } from '../profile/Avatar';

const MODE_LABELS: Record<RoomMode, string> = {
  site: 'сайт',
  stream: 'файл хоста',
  local: 'локальный файл',
};

function shortId(value: string | null): string {
  return value?.replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || '—';
}

interface ModerationPanelProps {
  open: boolean;
  members: MemberInfo[];
  selfUserId: string;
  hostUserId: string | null;
  driverId: string | null;
  canModerate: boolean;
  title: string;
  limit: number;
  closed: boolean;
  relayRoom: boolean;
  knock: boolean;
  mode: RoomMode;
  phase: RoomPhase;
  strategy: string;
  peerCount: number;
  hint: string | null;
  error: string | null;
  diagnostics?: { seq: number; drift: number | null; onShowZones?: () => void; onCopySite?: () => void };
  pendingCount: number;
  onClose: () => void;
  onKick: (userId: string) => void;
  onBan: (userId: string, scope: 'session' | 'forever') => void;
  onMute: (userId: string) => void;
  onTransfer: (userId: string) => void;
  onMeta: (patch: RoomMetaPayload) => void;
  onCloseRoom: () => void;
}

/**
 * Участники и модерация (§4.3, этап 6): у хоста — кик, бан, просьба выключить
 * микрофон, передача хоста и настройки комнаты; у гостя — только состав.
 */
export function ModerationPanel({
  open,
  members,
  selfUserId,
  hostUserId,
  driverId,
  canModerate,
  title,
  limit,
  closed,
  relayRoom,
  knock,
  mode,
  phase,
  strategy,
  peerCount,
  hint,
  error,
  diagnostics,
  pendingCount,
  onClose,
  onKick,
  onBan,
  onMute,
  onTransfer,
  onMeta,
  onCloseRoom,
}: ModerationPanelProps) {
  const [banFor, setBanFor] = useState<string | null>(null);
  const [actionsFor, setActionsFor] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState(title);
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

  useEffect(() => {
    if (open) {
      setBanFor(null);
      setActionsFor(null);
      setTitleDraft(title);
    }
  }, [open, title]);

  if (!open) {
    return null;
  }

  return (
    <div
      className="hw-modal"
      role="dialog"
      aria-modal="true"
      aria-label="Участники комнаты"
      data-hw-region="moderation"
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
          const controls = [...event.currentTarget.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), select:not(:disabled), summary',
          )].filter((control) => control.getClientRects().length > 0);
          const first = controls[0];
          const last = controls[controls.length - 1];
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
      <div className="hw-modal-card hw-moderation">
        <header className="hw-modal-head">
          <Icon name="users" size={18} />
          <h2>Участники</h2>
          <span className="hw-moderation-count">
            {members.length}/{limit}
          </span>
          <button
            ref={closeRef}
            type="button"
            className="hw-iconbtn"
            onClick={onClose}
            aria-label="Закрыть участников"
          >
            <Icon name="close" size={18} />
          </button>
        </header>

        <section className="hw-roomdetails" aria-label="Сведения о комнате">
          <h3 className="hw-roomdetails-title" dir="auto">{title}</h3>
          <div className="hw-roomdetails-meta">
            <span className="hw-modechip">{MODE_LABELS[mode]}</span>
            {closed && <span className="hw-metaflag"><Icon name="lock" size={11} /> закрытая</span>}
            {knock && <span className="hw-metaflag"><Icon name="door" size={11} /> стук</span>}
          </div>
          <p className="hw-note">
            {ROOM_PHASE_LABELS[phase]} · {relayRoom ? 'реле' : (strategy || '…')}
            {phase === 'joined' && peerCount === 0 ? ' · ждём второго' : ''}
          </p>
          {hint && hint !== error && <p className="hw-roomhint">{hint}</p>}
          {error && <p className="hw-roomhint is-error">{error}</p>}
        </section>

        {pendingCount > 0 && (
          <p className="hw-note">
            Ждут подтверждения: {pendingCount}. Карточка «Стучатся» появится
            поверх комнаты.
          </p>
        )}

        <ul className="hw-moderation-list" aria-label="Участники комнаты">
          {members.map((member) => {
            const isSelf = member.userId === selfUserId;
            const isHost = member.userId === hostUserId || member.host;
            return (
              <li key={member.userId} className="hw-moderation-row">
                <Avatar hash={member.avatarHash} name={member.name} color={member.color} size={36} />
                <div className="hw-moderation-name">
                  <strong>{member.name}</strong>
                  <span className="hw-moderation-flags">
                    {isHost ? (
                      <span className="hw-metaflag">
                        <Icon name="crown" size={11} /> хост
                      </span>
                    ) : null}
                    {isSelf && <span className="hw-metaflag">вы</span>}
                    {member.userId === driverId && <span className="hw-metaflag hw-metaflag--driver">ведёт</span>}
                  </span>
                </div>

                {canModerate && !isSelf && (
                  <button
                    type="button"
                    className={`hw-iconbtn${actionsFor === member.userId ? ' is-active' : ''}`}
                    aria-label={`Действия для ${member.name}`}
                    aria-expanded={actionsFor === member.userId}
                    aria-controls={`hw-member-actions-${member.userId}`}
                    onClick={() => {
                      setActionsFor(actionsFor === member.userId ? null : member.userId);
                      setBanFor(null);
                    }}
                  >
                    <Icon name="more" size={20} />
                  </button>
                )}

                {canModerate && !isSelf && actionsFor === member.userId ? (
                  <div className="hw-moderation-actions" id={`hw-member-actions-${member.userId}`}>
                    <button
                      type="button"
                      className="hw-ghost"
                      title={relayRoom ? 'Голос доступен в прямой комнате' : 'Попросить выключить микрофон'}
                      disabled={relayRoom}
                      aria-label={`Попросить ${member.name} выключить микрофон`}
                      onClick={() => onMute(member.userId)}
                    >
                      <Icon name="mic-off" size={16} /> Микрофон
                    </button>
                    <button
                      type="button"
                      className="hw-ghost"
                      title="Передать хост"
                      aria-label={`Передать хост ${member.name}`}
                      onClick={() => onTransfer(member.userId)}
                    >
                      <Icon name="crown" size={16} /> Передать хост
                    </button>
                    <button
                      type="button"
                      className="hw-ghost is-danger"
                      title="Исключить"
                      aria-label={`Исключить ${member.name}`}
                      onClick={() => onKick(member.userId)}
                    >
                      <Icon name="close" size={16} /> Исключить
                    </button>
                    <button
                      type="button"
                      className="hw-ghost is-danger"
                      title="Забанить"
                      aria-label={`Забанить ${member.name}`}
                      onClick={() => setBanFor(banFor === member.userId ? null : member.userId)}
                    >
                      <Icon name="lock" size={16} /> Забанить
                    </button>
                  </div>
                ) : null}

                {canModerate && !isSelf && banFor === member.userId ? (
                  <div className="hw-banrow">
                    <span>Бан:</span>
                    <button
                      type="button"
                      className="hw-ghost"
                      onClick={() => {
                        setBanFor(null);
                        onBan(member.userId, 'session');
                      }}
                    >
                      на сессию
                    </button>
                    <button
                      type="button"
                      className="hw-ghost is-danger"
                      onClick={() => {
                        setBanFor(null);
                        onBan(member.userId, 'forever');
                      }}
                    >
                      навсегда
                    </button>
                    <button
                      type="button"
                      className="hw-ghost"
                      onClick={() => setBanFor(null)}
                    >
                      отмена
                    </button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>

        {diagnostics && (
          <details className="hw-roomdiagnostics">
            <summary>Диагностика</summary>
            <div className="hw-roomdebug">
              <span>вы {shortId(selfUserId)}</span>
              <span>ведёт {driverId === selfUserId ? 'вы' : shortId(driverId)}</span>
              <span>seq {diagnostics.seq}</span>
              <span>drift {diagnostics.drift === null ? '—' : `${diagnostics.drift.toFixed(2)} с`}</span>
              <span>участников {members.length}</span>
              <span>{canModerate ? 'хост' : 'гость'}</span>
            </div>
            {diagnostics.onShowZones && <button type="button" className="hw-ghost" onClick={diagnostics.onShowZones}>
              <Icon name="bug" size={16} /> Зоны касания
            </button>}
            {diagnostics.onCopySite && <button type="button" className="hw-ghost" onClick={diagnostics.onCopySite}>
              <Icon name="copy" size={16} /> Скопировать сведения о плеере
            </button>}
          </details>
        )}

        {canModerate ? (
          <details className="hw-moderation-settings">
            <summary>
              <Icon name="settings" size={18} /> Настройки комнаты
              <Icon name="chevron-down" size={18} />
            </summary>
            <div className="hw-moderation-settings-body">
            <div className="hw-inlineform">
              <input
                className="hw-field"
                value={titleDraft}
                onChange={(event) => setTitleDraft(event.target.value)}
                maxLength={48}
                aria-label="Название комнаты"
                placeholder="Название комнаты"
              />
              <button
                type="button"
                className="hw-ghost"
                onClick={() => onMeta({ title: titleDraft.trim() || title })}
                disabled={!titleDraft.trim() || titleDraft.trim() === title}
              >
                Сохранить
              </button>
            </div>
            <label className="hw-create-row">
              <span>Участников</span>
              <select
                className="hw-field"
                value={limit}
                disabled={mode === 'stream'}
                onChange={(event) => onMeta({ limit: Number(event.target.value) })}
              >
                {[ROOM_LIMIT_MIN, 3, 4, 5, ROOM_LIMIT_MAX].map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <div className="hw-toggles">
              <button
                type="button"
                className={`hw-toggle${closed ? ' is-on' : ''}`}
                aria-pressed={closed}
                disabled={relayRoom}
                onClick={() => onMeta({ closed: !closed })}
              >
                <Icon name="lock" size={15} />
                <span>
                  <strong>Закрытая</strong>
                  <small>в лобби не показывается</small>
                </span>
              </button>
              <button
                type="button"
                className={`hw-toggle${knock ? ' is-on' : ''}`}
                aria-pressed={knock}
                onClick={() => onMeta({ knock: !knock })}
              >
                <Icon name="door" size={15} />
                <span>
                  <strong>Стучаться</strong>
                  <small>вход с подтверждением</small>
                </span>
              </button>
            </div>
            <button type="button" className="hw-ghost is-danger hw-close-room" onClick={onCloseRoom}>
              Закрыть комнату для всех
            </button>
            </div>
          </details>
        ) : (
          <p className="hw-note">
            Управлять комнатой может только хост. Он же видит «стук» и решает,
            кого впустить.
          </p>
        )}
      </div>
    </div>
  );
}
