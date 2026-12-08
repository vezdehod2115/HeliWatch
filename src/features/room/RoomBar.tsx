import { useState } from 'react';
import { Icon } from '../../app/icons';
import { DEV_TOOLS } from '../../app/flags';
import { isRelayRoomCode, type MemberInfo, type RoomMode, type RoomRole } from '../../net/protocol';
import type { RoomPhase } from '../../net/room';

interface RoomBarProps {
  code: string;
  title: string;
  role: RoomRole;
  mode: RoomMode;
  phase: RoomPhase;
  strategy: string;
  peerCount: number;
  members: MemberInfo[];
  limit: number;
  closed: boolean;
  knock: boolean;
  pendingCount: number;
  selfUserId: string;
  hostUserId: string | null;
  driverId: string | null;
  seq: number;
  drift: number | null;
  hint: string | null;
  error: string | null;
  zonesOpen: boolean;
  onLeave: () => void;
  onCopy: () => void;
  onResync: () => void;
  onToggleZones: () => void;
  /** Участники и модерация (этап 6). */
  onOpenMembers: () => void;
  /** Вход в PiP (этап 4): доступен, когда комната открыта. */
  onPip: () => void;
  pipAvailable: boolean;
}

const PHASE_LABELS: Record<RoomPhase, string> = {
  connecting: 'Подключение',
  waiting: 'Ожидание',
  joined: 'В комнате',
  reconnecting: 'Переподключение',
  unavailable: 'Нет ответа',
  closed: 'Закрыта',
  error: 'Ошибка',
};

function shortId(value: string | null): string {
  if (!value) {
    return '—';
  }
  return value.replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
}

/** Компактная шапка комнаты: код, состояние связи, участники и диагностика. */
export function RoomBar({
  code,
  title,
  role,
  mode,
  phase,
  strategy,
  peerCount,
  members,
  limit,
  closed,
  knock,
  pendingCount,
  selfUserId,
  hostUserId,
  driverId,
  seq,
  drift,
  hint,
  error,
  zonesOpen,
  onLeave,
  onCopy,
  onResync,
  onToggleZones,
  onOpenMembers,
  onPip,
  pipAvailable,
}: RoomBarProps) {
  const [debugOpen, setDebugOpen] = useState(false);
  const live = phase === 'joined';
  const relayRoom = isRelayRoomCode(code);
  const selfIsHost = hostUserId !== null ? hostUserId === selfUserId : role === 'host';
  const driver = driverId === selfUserId ? 'вы' : shortId(driverId);

  return (
    <header className="hw-roombar" data-hw-region="roombar">
      <div className="hw-roombar-main">
        <div className="hw-roombar-invite">
          <button
            type="button"
            className="hw-iconbtn"
            onClick={onLeave}
            aria-label="Выйти из комнаты"
            title="Выйти"
          >
            <Icon name="back" size={20} />
          </button>
          <button
            type="button"
            className={`hw-roomcode${relayRoom ? ' hw-roomcode--relay' : ''}`}
            onClick={onCopy}
            aria-label={`Скопировать ссылку на комнату, код ${code}`}
            title="Скопировать ссылку на комнату"
          >
            <span className="hw-roomcode-label">КОД</span>
            <strong>{code}</strong>
            <Icon name="copy" size={14} />
          </button>
        </div>
        <div className="hw-roombar-actions">
          <button
            type="button"
            className={`hw-iconbtn${pendingCount > 0 ? ' is-active' : ''}`}
            onClick={onOpenMembers}
            aria-label="Участники и модерация"
            title={pendingCount > 0 ? `Стучатся: ${pendingCount}` : 'Участники'}
          >
            <Icon name="users" size={18} />
            {pendingCount > 0 ? <span className="hw-badge-dot" aria-hidden="true" /> : null}
          </button>
          <button
            type="button"
            className="hw-iconbtn"
            onClick={onResync}
            aria-label="Запросить состояние у ведущего"
            title="Догнать ведущего"
            disabled={!live}
          >
            <Icon name="sync" size={18} />
          </button>
          <button
            type="button"
            className="hw-iconbtn"
            onClick={onPip}
            aria-label="Смотреть в маленьком окне"
            title="PiP"
            disabled={!pipAvailable || !live}
          >
            <Icon name="pip" size={18} />
          </button>
          {DEV_TOOLS ? (
            <button
              type="button"
              className={`hw-iconbtn${zonesOpen ? ' is-active' : ''}`}
              onClick={onToggleZones}
              aria-pressed={zonesOpen}
              aria-label="Показать зоны касания"
              title="Зоны касания"
            >
              <Icon name="bug" size={18} />
            </button>
          ) : null}
        </div>
        <div className="hw-roombar-summary">
          <h1 className="hw-roomtitle">{title || `Комната ${code}`}</h1>
          <span className="hw-roomphase">
            <span
              className={`hw-dot${live ? ' is-live' : phase === 'error' || phase === 'unavailable' ? ' is-busy' : ''}`}
              aria-hidden="true"
            />
            <span>{PHASE_LABELS[phase]}{live ? ` · ${members.length}/${limit}` : ''}</span>
          </span>
        </div>
      </div>

      <div className="hw-roombar-meta">
        <div className="hw-roombar-tags">
          <span className="hw-modechip">
            {mode === 'site'
              ? 'сайт'
              : mode === 'stream'
                ? 'файл хоста'
                : 'локальный файл'}
          </span>
          {closed ? (
            <span className="hw-metaflag">
              <Icon name="lock" size={11} /> закрытая
            </span>
          ) : null}
          {knock ? (
            <span className="hw-metaflag">
              <Icon name="door" size={11} /> стук
            </span>
          ) : null}
          <span className="hw-strategychip">
            {relayRoom ? 'реле' : (strategy || '…')}
            {live && peerCount === 0 ? ' · ждём второго' : ''}
          </span>
          {DEV_TOOLS && (
            <button
              type="button"
              className="hw-linkbtn"
              onClick={() => setDebugOpen((value) => !value)}
              aria-expanded={debugOpen}
            >
              {debugOpen ? 'Скрыть' : 'Диагностика'}
            </button>
          )}
        </div>
        {members.length > 0 && (
          <ul className="hw-members" role="list" aria-label="Участники комнаты">
            {members.map((member) => (
              <li
                key={member.userId}
                className="hw-member"
                style={{ borderColor: member.color }}
              >
                <span className="hw-member-dot" style={{ background: member.color }} aria-hidden="true" />
                <span className="hw-member-name">{member.name}</span>
                {member.host ? <span className="hw-member-host">хост</span> : null}
                {member.userId === driverId ? <span className="hw-member-driver">ведёт</span> : null}
              </li>
            ))}
          </ul>
        )}
      </div>

      {(hint || error) && (
        <div className={`hw-roomhint${error ? ' is-error' : ''}`} role="status">
          {error ?? hint}
        </div>
      )}

      {debugOpen && (
        <div className="hw-roomdebug">
          <span>вы {shortId(selfUserId)}</span>
          <span>ведёт {driver}</span>
          <span>seq {seq}</span>
          <span>drift {drift === null ? '—' : `${drift.toFixed(2)} с`}</span>
          <span>участников {members.length}</span>
          <span>{selfIsHost ? 'хост' : 'гость'}</span>
        </div>
      )}
    </header>
  );
}
