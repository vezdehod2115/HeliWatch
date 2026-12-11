import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  addIncomingDm: vi.fn(), addOutgoingDm: vi.fn(), setDmImagePath: vi.fn(), setDmStatus: vi.fn(),
  getFriend: vi.fn(), listFriends: vi.fn(), removeFriend: vi.fn(), upsertFriend: vi.fn(),
  countOutbox: vi.fn(), enqueueOutbox: vi.fn(), listOutboxForPeer: vi.fn(), markOutboxDelivered: vi.fn(),
  markOutboxDeliveredByMessageId: vi.fn(), markOutboxSent: vi.fn(), deleteOutbox: vi.fn(),
  readSetting: vi.fn(), readSettingsByPrefix: vi.fn(), writeSetting: vi.fn(),
  persistOutgoing: vi.fn(),
}));

vi.mock('../db/repo/dm', () => ({
  addIncomingDm: db.addIncomingDm, addOutgoingDm: db.addOutgoingDm, setDmImagePath: db.setDmImagePath, setDmStatus: db.setDmStatus,
}));
vi.mock('../db/repo/friends', () => ({ getFriend: db.getFriend, listFriends: db.listFriends, removeFriend: db.removeFriend, upsertFriend: db.upsertFriend }));
vi.mock('../db/repo/outbox', () => ({
  countOutbox: db.countOutbox, enqueueOutbox: db.enqueueOutbox, listOutboxForPeer: db.listOutboxForPeer,
  markOutboxDelivered: db.markOutboxDelivered, markOutboxDeliveredByMessageId: db.markOutboxDeliveredByMessageId,
  markOutboxSent: db.markOutboxSent, deleteOutbox: db.deleteOutbox,
}));
vi.mock('../db/repo/settings', () => ({ SETTINGS_KEYS: { friendPending: 'friend.pending', dmReadPrefix: 'dm.read.' }, readSetting: db.readSetting, readSettingsByPrefix: db.readSettingsByPrefix, writeSetting: db.writeSetting }));
vi.mock('../db/repo/dmOutgoing', () => ({ persistOutgoing: db.persistOutgoing }));

import { flushOutboxToPeer, handleDmEvent, sendDmText, sendDmImageMessage, queueSignedToPeer, sendFriendAccept, sendFriendRemove, sendFriendRequest } from './dm';

const eventCard = { name: 'Боря', color: '#8ab4ff' };
const friendRequest = {
  v: 1, t: 'friend-request', id: 'ULID123456789', ts: 1,
  from: 'self-user', rid: 'room-id', d: {},
};

function context() {
  return {
    transport: { createSigned: vi.fn(), sendEnvelope: vi.fn(), sendJson: vi.fn() },
    selfUserId: 'self-user', identity: {} as never, profile: { name: 'Аня', color: '#6ff0c4' },
    notify: vi.fn(), onChange: vi.fn(),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  db.getFriend.mockResolvedValue(null);
  db.listOutboxForPeer.mockResolvedValue([]);
  db.removeFriend.mockResolvedValue(true);
  db.upsertFriend.mockResolvedValue(true);
  db.readSetting.mockResolvedValue([]);
  db.writeSetting.mockResolvedValue(true);
  db.deleteOutbox.mockResolvedValue(true);
  db.persistOutgoing.mockImplementation(async (envelope, toUserId, changes) => {
    if (!await db.enqueueOutbox({ id: envelope.id, toUserId, payload: envelope, sig: envelope.sig })) return false;
    for (const id of changes.obsoleteIds ?? []) await db.deleteOutbox(id);
    return true;
  });
  db.enqueueOutbox.mockResolvedValue(true);
});

describe('личные сообщения: взаимное подтверждение дружбы и отложенное удаление', () => {
  it.each(['dm', 'friend-request', 'friend-accepted', 'friend-removed', 'dm-outbox'] as const)(
    'игнорирует %s заблокированного друга без записи, уведомления и ack', async (type) => {
      db.getFriend.mockResolvedValue({ blocked: true, displayName: 'Боря' });
      const ctx = context();
      const payload = { msgId: 'message123456', kind: 'text' as const, text: 'Привет', ts: 1 };
      const envelope = { ...friendRequest, t: 'dm-message', from: 'peer-user', d: payload };
      await handleDmEvent({ type, from: 'peer-user', payload, envelope, card: eventCard,
        messages: [envelope] } as Parameters<typeof handleDmEvent>[0], ctx);
      expect(db.addIncomingDm).not.toHaveBeenCalled();
      expect(db.writeSetting).not.toHaveBeenCalled();
      expect(db.upsertFriend).not.toHaveBeenCalled();
      expect(db.removeFriend).not.toHaveBeenCalled();
      expect(ctx.transport.sendJson).not.toHaveBeenCalled();
      expect(ctx.notify).not.toHaveBeenCalled();
    });

  it('проверяет блокировку заново в существующем канале и после разблокировки', async () => {
    const ctx = context();
    db.addIncomingDm.mockResolvedValue(true);
    const payload = { msgId: 'message123456', kind: 'text' as const, text: 'Привет', ts: 1 };
    const event = { type: 'dm' as const, from: 'peer-user', payload, envelope: friendRequest };
    db.getFriend.mockResolvedValue({ blocked: true });
    await handleDmEvent(event, ctx);
    expect(db.addIncomingDm).not.toHaveBeenCalled();
    db.getFriend.mockResolvedValue({ blocked: false, displayName: 'Боря' });
    await handleDmEvent(event, ctx);
    expect(db.addIncomingDm).toHaveBeenCalledTimes(1);
    expect(ctx.transport.sendJson).toHaveBeenCalledTimes(1);
  });

  it.each(['text', 'image', 'request', 'accept', 'queue'] as const)('не сообщает успех %s при отказе транзакции', async (kind) => {
    db.persistOutgoing.mockResolvedValue(false);
    const ctx = context();
    ctx.transport.createSigned.mockResolvedValue(friendRequest);
    const result = kind === 'text' ? await sendDmText(ctx, 'peer-user', 'Черновик')
      : kind === 'image' ? await sendDmImageMessage(ctx, 'peer-user', 'image-1', 'photo.jpg')
      : kind === 'request' ? await sendFriendRequest(ctx, 'peer-user')
      : kind === 'accept' ? await sendFriendAccept(ctx, 'peer-user', eventCard)
      : await queueSignedToPeer(ctx, 'friend-request', {}, 'peer-user');
    expect(result).toBeFalsy();
    expect(ctx.transport.sendEnvelope).not.toHaveBeenCalled();
    expect(db.setDmStatus).not.toHaveBeenCalled();
    expect(db.upsertFriend).not.toHaveBeenCalled();
  });

  it('игнорирует friend-accept без друга или исходящей заявки', async () => {
    await handleDmEvent({ type: 'friend-accepted', from: 'peer-user', card: eventCard }, context());
    expect(db.upsertFriend).not.toHaveBeenCalled();
  });

  it('принимает friend-accept только при наличии исходящей заявки', async () => {
    db.listOutboxForPeer.mockResolvedValue([{ id: 'request-1', payloadJson: JSON.stringify({ ...friendRequest, to: 'peer-user' }) }]);
    await handleDmEvent({ type: 'friend-accepted', from: 'peer-user', card: eventCard }, context());
    expect(db.upsertFriend).toHaveBeenCalledWith(expect.objectContaining({ userId: 'peer-user', displayName: 'Боря' }));
  });

  it.each(['request', 'accept'] as const)('после удаления и нового %s не отправляет старый friend-remove', async (action) => {
    const queue = new Map<string, { id: string; payloadJson: string; sig: string }>();
    const ctx = context();
    let sequence = 0;
    ctx.transport.createSigned.mockImplementation(async (type, data, to) => ({
      ...friendRequest, id: `ULID12345678${++sequence}`, t: type, d: data, to, sig: 'signature',
    }));
    db.enqueueOutbox.mockImplementation(async (entry) => {
      queue.set(entry.id, { id: entry.id, payloadJson: JSON.stringify(entry.payload), sig: entry.sig });
      return true;
    });
    db.listOutboxForPeer.mockImplementation(async () => [...queue.values()]);
    db.deleteOutbox.mockImplementation(async (id) => queue.delete(id));
    await sendFriendRemove(ctx, 'peer-user');
    expect([...queue.values()].map((entry) => JSON.parse(entry.payloadJson).t)).toEqual(['friend-remove']);
    if (action === 'request') {
      await sendFriendRequest(ctx, 'peer-user');
    } else {
      await sendFriendAccept(ctx, 'peer-user', eventCard);
    }
    ctx.transport.sendJson.mockReturnValue(true);
    await flushOutboxToPeer(ctx.transport, ctx.selfUserId, 'peer-user');
    expect(ctx.transport.sendJson).toHaveBeenCalledWith('dm-outbox-offer', {
      messages: [expect.objectContaining({ t: `friend-${action}`, to: 'peer-user' })],
    }, 'peer-user');
  });

  it('удаление отменяет старые заявки и подтверждения', async () => {
    db.listOutboxForPeer.mockResolvedValue([
      { id: 'request', payloadJson: JSON.stringify(friendRequest) },
      { id: 'accept', payloadJson: JSON.stringify({ ...friendRequest, t: 'friend-accept' }) },
      { id: 'message', payloadJson: JSON.stringify({ ...friendRequest, t: 'dm-message' }) },
    ]);
    db.deleteOutbox.mockResolvedValue(true);
    const ctx = context();
    ctx.transport.createSigned.mockResolvedValue({ ...friendRequest, t: 'friend-remove' });
    await sendFriendRemove(ctx, 'peer-user');
    expect(db.deleteOutbox.mock.calls).toEqual([['request'], ['accept']]);
  });

  it('не отправляет новую заявку, если транзакция отмены старого удаления отклонена', async () => {
    db.listOutboxForPeer.mockResolvedValue([{ id: 'remove', payloadJson: JSON.stringify({ ...friendRequest, t: 'friend-remove' }) }]);
    db.persistOutgoing.mockResolvedValue(false);
    const ctx = context();
    ctx.transport.createSigned.mockResolvedValue(friendRequest);
    expect(await sendFriendRequest(ctx, 'peer-user')).toBe(false);
    expect(ctx.transport.sendEnvelope).not.toHaveBeenCalled();
  });

  it('помечает отправленной только корректную запись после отфильтрованных', async () => {
    const envelope = {
      ...friendRequest, t: 'dm-message', to: 'peer-user', sig: 'signature',
      d: { msgId: 'message-123456', kind: 'text', text: 'После переноса', ts: 1 },
    };
    db.listOutboxForPeer.mockResolvedValue([
      { id: 'broken', payloadJson: '{', sig: 'signature' },
      { id: 'foreign', payloadJson: JSON.stringify({ ...envelope, from: 'other-user' }), sig: 'signature' },
      { id: envelope.id, payloadJson: JSON.stringify(envelope), sig: envelope.sig },
    ]);
    const ctx = context();
    ctx.transport.sendJson.mockReturnValue(true);
    expect(await flushOutboxToPeer(ctx.transport, ctx.selfUserId, 'peer-user')).toBe(1);
    expect(ctx.transport.sendJson).toHaveBeenCalledWith('dm-outbox-offer', { messages: [envelope] }, 'peer-user');
    expect(db.markOutboxSent.mock.calls).toEqual([[envelope.id, expect.any(Number)]]);
    expect(db.setDmStatus.mock.calls).toEqual([['message-123456', 'sent']]);
  });

  it('сохраняет очередь и статус pending при отказе транспорта', async () => {
    const envelope = { ...friendRequest, to: 'peer-user', sig: 'signature' };
    db.listOutboxForPeer.mockResolvedValue([{ id: envelope.id, payloadJson: JSON.stringify(envelope), sig: envelope.sig }]);
    const ctx = context();
    ctx.transport.sendJson.mockReturnValue(false);
    expect(await flushOutboxToPeer(ctx.transport, ctx.selfUserId, 'peer-user')).toBe(0);
    expect(db.markOutboxSent).not.toHaveBeenCalled();
    expect(db.setDmStatus).not.toHaveBeenCalled();
  });

  it('применяет friend-remove из проверенной пачки outbox и безопасно повторяет удаление', async () => {
    const message = { v: 1, t: 'friend-remove', id: 'ULID123456789', ts: 1, from: 'peer-user', rid: 'room-id', d: {} };
    const ctx = context();
    await handleDmEvent({ type: 'dm-outbox', from: 'peer-user', messages: [message] }, ctx);
    await handleDmEvent({ type: 'dm-outbox', from: 'peer-user', messages: [message] }, ctx);
    expect(db.removeFriend).toHaveBeenCalledTimes(2);
    expect(ctx.notify).not.toHaveBeenCalled();
  });
});
