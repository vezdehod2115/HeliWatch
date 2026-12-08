import { describe, expect, it } from 'vitest';
import { ROOM_LIMIT_DEFAULT, STREAM_ROOM_LIMIT } from '../../net/protocol';
import { DEFAULT_ROOM_CREATION_OPTIONS, resolveRoomCreationOptions } from './roomCreation';

const defaults = DEFAULT_ROOM_CREATION_OPTIONS;

describe('создание комнаты', () => {
  it.each(['site', 'local'] as const)('для %s по умолчанию выбирается реле без публикации в лобби', (mode) => {
    expect(resolveRoomCreationOptions({ ...defaults, mode })).toEqual({
      mode, relay: true, closed: true, limit: ROOM_LIMIT_DEFAULT,
    });
  });

  it('раздаёт файл хоста только напрямую и не переносит ограничение на свой файл', () => {
    const draft = { ...defaults, limit: 5 };
    expect(resolveRoomCreationOptions({ ...draft, mode: 'stream' })).toEqual({
      mode: 'stream', relay: false, closed: false, limit: STREAM_ROOM_LIMIT,
    });
    expect(resolveRoomCreationOptions({ ...draft, mode: 'local' })).toEqual({
      mode: 'local', relay: true, closed: true, limit: 5,
    });
  });

  it('помнит выбранное прямое подключение при смене файловых режимов', () => {
    const draft = { ...defaults, preferRelay: false };
    expect(resolveRoomCreationOptions({ ...draft, mode: 'stream' }).relay).toBe(false);
    expect(resolveRoomCreationOptions({ ...draft, mode: 'local' })).toEqual({
      mode: 'local', relay: false, closed: false, limit: ROOM_LIMIT_DEFAULT,
    });
  });

  it('отличает принудительное закрытие релейной комнаты от выбора хоста в прямой', () => {
    expect(resolveRoomCreationOptions(defaults).closed).toBe(true);
    expect(resolveRoomCreationOptions({ ...defaults, preferRelay: false }).closed).toBe(false);

    const privateDraft = { ...defaults, directClosed: true };
    expect(resolveRoomCreationOptions({ ...privateDraft, mode: 'stream' }).closed).toBe(true);
    expect(resolveRoomCreationOptions({ ...privateDraft, preferRelay: false }).closed).toBe(true);
  });
});
