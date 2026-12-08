import { normalizeRoomLimit, ROOM_LIMIT_DEFAULT, type RoomMode } from '../../net/protocol';
import type { RoomSetup } from './types';

interface RoomCreationOptions {
  mode: RoomMode;
  preferRelay: boolean;
  directClosed: boolean;
  limit: number;
}

export const DEFAULT_ROOM_CREATION_OPTIONS: RoomCreationOptions = {
  mode: 'site',
  preferRelay: true,
  directClosed: false,
  limit: ROOM_LIMIT_DEFAULT,
};

/** Ограничения режима не меняют выбор пользователя для других режимов. */
export function resolveRoomCreationOptions({
  mode,
  preferRelay,
  directClosed,
  limit,
}: RoomCreationOptions): Pick<RoomSetup, 'mode' | 'relay' | 'closed' | 'limit'> {
  const relay = mode !== 'stream' && preferRelay;
  return { mode, relay, closed: relay || directClosed, limit: normalizeRoomLimit(limit, mode) };
}
