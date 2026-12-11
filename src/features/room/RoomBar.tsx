import { Icon } from '../../app/icons';
import { isRelayRoomCode } from '../../net/protocol';
import type { RoomPhase } from '../../net/room';
import { ROOM_PHASE_LABELS, roomTitleOrCode } from './roomCopy';

interface RoomBarProps {
  code: string;
  title: string;
  phase: RoomPhase;
  memberCount: number;
  limit: number;
  pendingCount: number;
  hint: string | null;
  error: string | null;
  onLeave: () => void;
  onCopy: () => void;
  onResync: () => void;
  onOpenMembers: () => void;
  onPip: () => void;
  pipAvailable: boolean;
}

/** Действия в одну строку; полный заголовок и сведения — в «Участниках». */
export function RoomBar({
  code,
  title,
  phase,
  memberCount,
  limit,
  pendingCount,
  hint,
  error,
  onLeave,
  onCopy,
  onResync,
  onOpenMembers,
  onPip,
  pipAvailable,
}: RoomBarProps) {
  const live = phase === 'joined';
  const roomTitle = roomTitleOrCode(title, code);
  const customTitle = roomTitle !== `Комната ${code}` ? roomTitle : null;
  const failed = Boolean(error) || phase === 'error';
  const showSummary = customTitle !== null || !live || failed;
  // Routine hints remain available in the participants sheet, not in a second row.
  const note = error ?? (!live ? hint : null);
  const membersLabel = `Участники и сведения о комнате: ${memberCount} из ${limit}${pendingCount > 0 ? `, стучатся: ${pendingCount}` : ''}`;

  return (
    <header className="hw-roombar" data-hw-region="roombar">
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
          className={`hw-roomcode${isRelayRoomCode(code) ? ' hw-roomcode--relay' : ''}`}
          onClick={onCopy}
          aria-label={`Скопировать ссылку на комнату, код ${code}`}
          title={`Скопировать ссылку на комнату: ${code}`}
        >
          <strong>{code}</strong>
          <Icon name="copy" size={13} />
        </button>
      </div>

      <div className="hw-roombar-actions">
        <button
          type="button"
          className={`hw-iconbtn hw-roombar-members${pendingCount > 0 ? ' is-active' : ''}`}
          onClick={onOpenMembers}
          aria-label={membersLabel}
          aria-haspopup="dialog"
          title={pendingCount > 0 ? `Стучатся: ${pendingCount}` : 'Участники и сведения о комнате'}
        >
          <Icon name="users" size={18} />
          <span className="hw-roombar-count" aria-hidden="true">{memberCount}/{limit}</span>
          {pendingCount > 0 && <span className="hw-badge-dot" aria-hidden="true" />}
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
      </div>

      {showSummary ? (
        <div className="hw-roombar-summary">
          {customTitle && <h1 className="hw-roomtitle" dir="auto" title={customTitle}>{customTitle}</h1>}
          <div className={`hw-roomphase${failed ? ' is-error' : ''}`} role="status">
            <span
              className={`hw-dot${live && !failed ? ' is-live' : phase === 'unavailable' ? ' is-busy' : ''}`}
              aria-hidden="true"
            />
            <span className="hw-roomphase-label">{ROOM_PHASE_LABELS[phase]}</span>
            {note && <span className="hw-roomphase-note" title={note}>· {note}</span>}
          </div>
        </div>
      ) : (
        <span className="hw-roombar-joined" role="status">{ROOM_PHASE_LABELS.joined}</span>
      )}
    </header>
  );
}
