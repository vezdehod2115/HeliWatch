/*
 * Личные сообщения и друзья поверх DataChannel (этап 7, §4.3).
 *
 * Модуль знает про SQLite и outbox, но не про React и не про конкретный
 * транспорт: комната, парная комната и инвайт-комната дают одинаковый набор
 * методов (createSigned/sendEnvelope/sendJson), поэтому одна и та же логика
 * работает везде, а UI получает общий поток событий.
 *
 * Ключевое правило: друг — это только взаимное подтверждение. Одиночный
 * `friend-request` лежит в ожидающих и на запись в друзьях не влияет.
 */

import type { Identity } from './identity';
import type { Envelope, FriendCard } from './protocol';
import {
  DM_OUTBOX_MAX,
  DM_TEXT_MAX,
  FRIEND_NOTE_MAX,
  createUlid,
  isDmMessagePayload,
  isEnvelope,
  isFriendCard,
  isFriendRequestPayload,
  normalizeChatText,
  type DmMessagePayload,
} from './protocol';
import { addIncomingDm, setDmImagePath, setDmStatus } from '../db/repo/dm';
import { persistOutgoing, type OutgoingChanges } from '../db/repo/dmOutgoing';
import {
  getFriend,
  listFriends,
  removeFriend,
  upsertFriend,
} from '../db/repo/friends';
import {
  countOutbox,
  listOutboxForPeer,
  markOutboxDelivered,
  markOutboxDeliveredByMessageId,
  markOutboxSent,
  deleteOutbox,
} from '../db/repo/outbox';
import {
  SETTINGS_KEYS,
  readSetting,
  readSettingsByPrefix,
  writeSetting,
} from '../db/repo/settings';

export interface DmProfile {
  name: string;
  color: string;
  avatarHash?: string | null;
}

/**
 * Общий транспорт для комнаты, парной и инвайт-комнаты. `PairRoom` и
 * `RoomClient` реализуют его без наследования.
 */
export interface DmTransportLike {
  createSigned(type: string, data: unknown, toUserId: string): Promise<Envelope | null>;
  sendEnvelope(envelope: Envelope, toUserId?: string): boolean;
  sendJson(type: string, data: unknown, toUserId?: string): boolean;
  hasPeer?(userId: string): boolean;
}

export interface PendingFriendRequest {
  userId: string;
  name: string;
  color: string;
  avatarHash?: string;
  note?: string;
  at: number;
}

export type DmIncomingEvent =
  | { type: 'friend-request'; from: string; card: FriendCard; note?: string }
  | { type: 'friend-accepted'; from: string; card: FriendCard }
  | { type: 'friend-removed'; from: string }
  | { type: 'dm'; from: string; payload: DmMessagePayload; envelope: Envelope }
  | { type: 'dm-ack'; from: string; msgId: string }
  | { type: 'dm-outbox'; from: string; messages: Envelope[] }
  | { type: 'dm-outbox-sync'; from: string; ids: string[] };

export interface DmContext {
  transport: DmTransportLike;
  selfUserId: string;
  identity: Identity;
  profile: DmProfile;
  notify: (text: string) => void;
  /** UI просит перечитать сообщения/друзей. */
  onChange?: () => void;
}

/** Когда `sent` без ack повторяем предложение outbox, а не долбим канал. */
const RETRY_OFFER_MS = 60_000;

/**
 * Фото и `dm-message` могут прийти в любом порядке: чанки — бинарным action,
 * ссылка на них — JSON-сообщением. Держим небольшую карту imageId → путь,
 * чтобы сообщение, пришедшее вторым, сразу получило `image_path`.
 */
const incomingImages = new Map<string, string>();

export function rememberIncomingDmImage(imageId: string, path: string): void {
  if (incomingImages.size >= 32) {
    const oldest = incomingImages.keys().next().value;
    if (typeof oldest === 'string') {
      incomingImages.delete(oldest);
    }
  }
  incomingImages.set(imageId, path);
}

function cardToProfile(card: FriendCard): DmProfile {
  return { name: card.name, color: card.color, avatarHash: card.avatarHash };
}

export async function readFriendRequests(): Promise<PendingFriendRequest[]> {
  const raw = await readSetting<unknown>(SETTINGS_KEYS.friendPending, []);
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((item): item is PendingFriendRequest => {
    if (typeof item !== 'object' || item === null) {
      return false;
    }
    const data = item as Record<string, unknown>;
    return (
      typeof data.userId === 'string' &&
      typeof data.name === 'string' &&
      typeof data.color === 'string' &&
      typeof data.at === 'number'
    );
  });
}

async function saveFriendRequests(list: PendingFriendRequest[]): Promise<void> {
  await writeSetting(SETTINGS_KEYS.friendPending, list.slice(0, 32));
}

export async function addFriendRequest(request: PendingFriendRequest): Promise<void> {
  const list = await readFriendRequests();
  const next = list.filter((item) => item.userId !== request.userId);
  next.push(request);
  await saveFriendRequests(next);
}

export async function dropFriendRequest(userId: string): Promise<void> {
  const list = await readFriendRequests();
  const next = list.filter((item) => item.userId !== userId);
  if (next.length !== list.length) {
    await saveFriendRequests(next);
  }
}

/** Отметки прочтения лички: `dm.lastRead.<userId>`. */
export async function readDmReadMarks(): Promise<Record<string, number>> {
  const values = await readSettingsByPrefix(SETTINGS_KEYS.dmReadPrefix);
  const result: Record<string, number> = {};
  for (const [userId, value] of Object.entries(values)) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      result[userId] = value;
    }
  }
  return result;
}

export async function markConversationRead(peerUserId: string): Promise<void> {
  await writeSetting(`${SETTINGS_KEYS.dmReadPrefix}${peerUserId}`, Date.now());
}

/** Подписать и поставить в outbox; сразу отправить, если друг на связи. */
export async function queueSignedToPeer(
  context: DmContext,
  type: string,
  data: unknown,
  toUserId: string,
  options: OutgoingChanges = {},
): Promise<Envelope | null> {
  const envelope = await context.transport.createSigned(type, data, toUserId);
  if (!envelope) {
    return null;
  }
  if (!await persistOutgoing(envelope, toUserId, options)) return null;
  if (context.transport.hasPeer?.(toUserId)) {
    const sent = context.transport.sendEnvelope(envelope, toUserId);
    if (sent) {
      await markOutboxSent(envelope.id, Date.now() + RETRY_OFFER_MS);
      if (options.message) {
        await setDmStatus(options.message.id, 'sent');
      }
    }
  }
  return envelope;
}

/** Заявка в друзья: ссылка не нужна — userId приходит из приглашения. */
export async function sendFriendRequest(
  context: DmContext,
  toUserId: string,
  note?: string,
): Promise<boolean> {
  if (context.selfUserId === toUserId) {
    return false;
  }
  const payload = {
    name: context.profile.name,
    color: context.profile.color,
    avatarHash: context.profile.avatarHash ?? undefined,
    note: note ? note.slice(0, FRIEND_NOTE_MAX) : undefined,
  };
  if ((await getFriend(toUserId))?.blocked) return false;
  const obsoleteIds = await outboxFriendCommandIds(toUserId, ['friend-remove']);
  const envelope = await queueSignedToPeer(context, 'friend-request', payload, toUserId, { obsoleteIds });
  return envelope !== null;
}

/**
 * Подтверждение дружбы: запись появляется сразу у обоих. Оно тоже уходит в
 * outbox — если собеседник отключился, подтверждение дождётся встречи.
 */
export async function sendFriendAccept(
  context: DmContext,
  toUserId: string,
  card?: FriendCard,
): Promise<boolean> {
  const friend = await getFriend(toUserId);
  if (friend?.blocked) return false;
  const profile = card ? cardToProfile(card) : null;
  if (!friend && !profile) {
    return false;
  }
  const payload = {
    name: context.profile.name,
    color: context.profile.color,
    avatarHash: context.profile.avatarHash ?? undefined,
  };
  const envelope = await queueSignedToPeer(context, 'friend-accept', payload, toUserId, {
    obsoleteIds: await outboxFriendCommandIds(toUserId, ['friend-remove', 'friend-request']),
    pendingRequests: await pendingWithout(toUserId),
    friend: {
      displayName: friend?.displayName ?? profile?.name ?? 'Друг',
      nameColor: friend?.nameColor ?? profile?.color ?? '#6ff0c4',
      avatarHash: friend?.avatarHash ?? profile?.avatarHash ?? null,
    },
  });
  return envelope !== null;
}

async function deleteOutboxFriendRequests(userId: string): Promise<void> {
  await deleteOutboxFriendCommands(userId, ['friend-request']);
}

async function pendingWithout(userId: string) {
  return { key: SETTINGS_KEYS.friendPending, value: (await readFriendRequests()).filter((item) => item.userId !== userId) };
}

async function outboxFriendCommandIds(userId: string, types: string[]): Promise<string[]> {
  return (await listOutboxForPeer(userId)).filter((entry) => {
    const type = outboxType(entry.payloadJson);
    return type && types.includes(type);
  }).map((entry) => entry.id);
}

/** Новое решение о дружбе отменяет противоположные команды прошлой связи. */
async function deleteOutboxFriendCommands(userId: string, types: string[]): Promise<void> {
  const entries = await listOutboxForPeer(userId);
  for (const entry of entries) {
    const type = outboxType(entry.payloadJson);
    if (type && types.includes(type)) {
      if (!await deleteOutbox(entry.id)) {
        throw new Error('Не удалось отменить устаревшую команду дружбы');
      }
    }
  }
}

function outboxType(payloadJson: string): string | null {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    return isEnvelope(parsed) ? parsed.t : null;
  } catch {
    return null;
  }
}

export async function sendFriendRemove(context: DmContext, toUserId: string): Promise<void> {
  const envelope = await queueSignedToPeer(context, 'friend-remove', {}, toUserId, {
    obsoleteIds: await outboxFriendCommandIds(toUserId, ['friend-request', 'friend-accept']),
    friend: 'remove', pendingRequests: await pendingWithout(toUserId),
  });
  if (!envelope) throw new Error('Не удалось сохранить удаление друга');
  context.onChange?.();
}

/** Текст личного сообщения: pending → sent → delivered по `dm-ack`. */
export async function sendDmText(
  context: DmContext,
  toUserId: string,
  raw: string,
): Promise<string | null> {
  const text = normalizeChatText(raw);
  if (!text || text.length > DM_TEXT_MAX) {
    return null;
  }
  const msgId = createUlid();
  const payload: DmMessagePayload = {
    msgId,
    kind: 'text',
    text,
    ts: Date.now(),
  };
  const envelope = await queueSignedToPeer(context, 'dm-message', payload, toUserId, {
    message: { id: msgId, kind: 'text', body: text, ts: payload.ts },
  });
  if (!envelope) {
    return null;
  }
  return msgId;
}

/** Сообщение с фото: сначала байты, потом `dm-message` со ссылкой на imageId. */
export async function sendDmImageMessage(
  context: DmContext,
  toUserId: string,
  imageId: string,
  imagePath: string | null,
): Promise<string | null> {
  const msgId = createUlid();
  const payload: DmMessagePayload = {
    msgId,
    kind: 'image',
    imageId,
    ts: Date.now(),
  };
  const envelope = await queueSignedToPeer(context, 'dm-message', payload, toUserId, {
    message: { id: msgId, kind: 'image', body: imageId, ts: payload.ts, imagePath },
  });
  return envelope ? msgId : null;
}

/** Предложить другу всё, что накопилось в outbox, одним сообщением. */
export async function flushOutboxToPeer(
  transport: DmTransportLike,
  selfUserId: string,
  peerUserId: string,
): Promise<number> {
  if ((await getFriend(peerUserId))?.blocked) return 0;
  const entries = await listOutboxForPeer(peerUserId);
  if (entries.length === 0) {
    return 0;
  }
  const selected: { entry: (typeof entries)[number]; envelope: Envelope }[] = [];
  for (const entry of entries) {
    try {
      const parsed: unknown = JSON.parse(entry.payloadJson);
      if (!isEnvelope(parsed) || parsed.from !== selfUserId) {
        continue;
      }
      if (parsed.sig !== entry.sig && entry.sig) {
        parsed.sig = entry.sig;
      }
      if (!parsed.sig) {
        continue;
      }
      selected.push({ entry, envelope: parsed });
    } catch {
      continue;
    }
  }
  if (selected.length === 0) {
    return 0;
  }
  const chunk = selected.slice(0, DM_OUTBOX_MAX);
  const sent = transport.sendJson('dm-outbox-offer', { messages: chunk.map(({ envelope }) => envelope) }, peerUserId);
  if (!sent) {
    return 0;
  }
  const now = Date.now();
  for (const { entry, envelope } of chunk) {
    await markOutboxSent(entry.id, now + RETRY_OFFER_MS);
    if (envelope.t === 'dm-message' && isDmMessagePayload(envelope.d)) {
      await setDmStatus(envelope.d.msgId, 'sent');
    }
  }
  return chunk.length;
}

/** Сколько исходящего ещё не доставлено — для бейджа в интерфейсе. */
export async function pendingOutboxCount(): Promise<number> {
  return countOutbox();
}

/**
 * Обработать входящее событие друга/лички. Возвращает true, если это событие
 * относилось к этапу 7 (тогда комнатный обработчик не должен его дублировать).
 */
export async function handleDmEvent(
  event: DmIncomingEvent,
  context: DmContext,
): Promise<void> {
  if ((await getFriend(event.from))?.blocked) return;
  switch (event.type) {
    case 'friend-request': {
      const existing = await getFriend(event.from);
      if (existing) {
        // Уже друзья: повторная заявка — просто подтверждаем.
        await sendFriendAccept(context, event.from);
        return;
      }
      const outgoing = await listOutboxForPeer(event.from);
      const mutual = outgoing.some(
        (entry) => outboxType(entry.payloadJson) === 'friend-request',
      );
      if (mutual) {
        // Встречные заявки: обе стороны хотели дружбы — подтверждаем молча.
        if (!await sendFriendAccept(context, event.from, event.card)) return;
        context.notify(`Вы теперь друзья: ${event.card.name}`);
        context.onChange?.();
        return;
      }
      await addFriendRequest({
        userId: event.from,
        name: event.card.name,
        color: event.card.color,
        avatarHash: event.card.avatarHash,
        note: event.note,
        at: Date.now(),
      });
      context.notify(`${event.card.name} просит добавить в друзья`);
      context.onChange?.();
      return;
    }
    case 'friend-accepted': {
      const friend = await getFriend(event.from);
      const outgoing = await listOutboxForPeer(event.from);
      const requested = outgoing.some(
        (entry) => outboxType(entry.payloadJson) === 'friend-request',
      );
      if (!friend && !requested) {
        return;
      }
      await upsertFriend({
        userId: event.from,
        displayName: event.card.name,
        nameColor: event.card.color,
        avatarHash: event.card.avatarHash,
      });
      await deleteOutboxFriendRequests(event.from);
      await dropFriendRequest(event.from);
      context.notify(`${event.card.name} теперь у вас в друзьях`);
      context.onChange?.();
      return;
    }
    case 'friend-removed': {
      const friend = await getFriend(event.from);
      await removeFriend(event.from);
      if (friend) {
        context.notify(`${friend.displayName} удалил вас из друзей`);
      }
      context.onChange?.();
      return;
    }
    case 'dm': {
      await handleIncomingDm(event, context);
      return;
    }
    case 'dm-ack': {
      await setDmStatus(event.msgId, 'delivered');
      await markOutboxDelivered(event.msgId);
      await markOutboxDeliveredByMessageId(event.msgId);
      context.onChange?.();
      return;
    }
    case 'dm-outbox': {
      for (const message of event.messages) {
        if (!isEnvelope(message)) {
          continue;
        }
        if (message.t === 'dm-message' && isDmMessagePayload(message.d)) {
          await handleIncomingDm(
            { type: 'dm', from: message.from, payload: message.d, envelope: message },
            context,
            true,
          );
        } else if (message.t === 'friend-request' && isFriendRequestPayload(message.d)) {
          await handleDmEvent(
            {
              type: 'friend-request',
              from: message.from,
              card: {
                name: message.d.name,
                color: message.d.color,
                avatarHash: message.d.avatarHash,
              },
              note: message.d.note,
            },
            context,
          );
        } else if (message.t === 'friend-accept' && isFriendCard(message.d)) {
          await handleDmEvent(
            {
              type: 'friend-accepted',
              from: message.from,
              card: {
                name: message.d.name,
                color: message.d.color,
                avatarHash: message.d.avatarHash,
              },
            },
            context,
          );
        } else if (message.t === 'friend-remove') {
          await handleDmEvent({ type: 'friend-removed', from: message.from }, context);
        }
      }
      context.onChange?.();
      return;
    }
    case 'dm-outbox-sync': {
      if (event.ids.length > 0) {
        await flushOutboxToPeer(context.transport, context.selfUserId, event.from);
      }
      return;
    }
    default:
      return;
  }
}

async function handleIncomingDm(
  event: Extract<DmIncomingEvent, { type: 'dm' }>,
  context: DmContext,
  fromOutbox = false,
): Promise<void> {
  const friend = await getFriend(event.from);
  if (!friend || friend.blocked) {
    // Личка только для друзей: чужой канал не должен класть сообщения в БД.
    return;
  }
  const inserted = await addIncomingDm({
    id: event.payload.msgId,
    peerUserId: event.from,
    kind: event.payload.kind,
    // У фото в body лежит imageId: по нему файл из `image-*` привязывается к
    // сообщению (отдельной колонки под imageId в §5 нет).
    body:
      event.payload.kind === 'image'
        ? (event.payload.imageId ?? '')
        : (event.payload.text ?? ''),
    ts: event.payload.ts,
    sig: event.envelope.sig ?? null,
    imagePath:
      event.payload.kind === 'image'
        ? incomingImages.get(event.payload.imageId ?? '') ?? null
        : null,
  });
  if (inserted && event.payload.kind === 'image' && event.payload.imageId) {
    const path = incomingImages.get(event.payload.imageId);
    if (path) {
      await setDmImagePath(event.payload.msgId, path);
    }
  }
  if (inserted) {
    context.transport.sendJson(
      'dm-ack',
      { msgId: event.payload.msgId, ts: Date.now() },
      event.from,
    );
    if (!fromOutbox) {
      context.notify(`${friend.displayName}: личное сообщение`);
    }
  }
  context.onChange?.();
}

/** Друзья для UI: один вызов вместо трёх репозиториев. */
export async function listFriendCards(): Promise<
  Array<{ userId: string; name: string; color: string; avatarHash: string | null }>
> {
  const friends = await listFriends();
  return friends.map((friend) => ({
    userId: friend.userId,
    name: friend.displayName,
    color: friend.nameColor,
    avatarHash: friend.avatarHash,
  }));
}

export { cardToProfile };
