import type { RoomPhase } from '../../net/room';

export const ROOM_PHASE_LABELS: Record<RoomPhase, string> = {
  connecting: 'Подключение',
  waiting: 'Ожидание',
  joined: 'В комнате',
  reconnecting: 'Переподключение',
  unavailable: 'Нет ответа',
  closed: 'Закрыта',
  error: 'Ошибка',
};

export function roomTitleOrCode(title: string, code: string): string {
  return title || `Комната ${code}`;
}
