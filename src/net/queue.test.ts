import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { RoomQueue } from '../features/room/RoomQueue';
import {
  appendSiteQueueItem,
  confirmedBrowseItem,
  nextSiteQueueIndex,
  siteQueueIndex,
  type BrowseQueueIntent,
} from '../features/room/siteQueue';
import { createIdentity } from './identity';
import {
  QUEUE_MAX,
  createEnvelope,
  generateRoomCode,
  normalizeQueueData,
  normalizeQueueItem,
  normalizeSitePlayer,
  type Envelope,
  type QueueItem,
  type RoomMode,
  type RoomRole,
} from './protocol';
import { RoomClient, type RoomEvent } from './room';
import type { Channel } from './transport';

describe('Очередь видео (этап 8)', () => {
  it('нормализует ссылку и обрезает название', () => {
    expect(normalizeQueueItem({ url: 'https://youtu.be/abc', title: '  Ролик  ' })).toEqual({
      url: 'https://youtu.be/abc',
      title: 'Ролик',
    });
    expect(normalizeQueueItem({ url: 'https://youtu.be/abc' })?.title).toBe('youtu.be/abc');
    expect(
      normalizeQueueItem({ url: 'https://youtu.be/abc', title: 'x'.repeat(500) })?.title,
    ).toHaveLength(120);
  });

  it('отклоняет не-URL и javascript:', () => {
    expect(normalizeQueueItem({ url: 'javascript:alert(1)' })).toBeNull();
    expect(normalizeQueueItem({ url: '' })).toBeNull();
    expect(normalizeQueueItem(null)).toBeNull();
    expect(normalizeQueueItem({ url: 42 })).toBeNull();
  });

  it('ограничивает очередь и индекс', () => {
    const items = Array.from({ length: QUEUE_MAX + 1 }, (_, index) => ({
      url: `https://example.com/${index}`,
      title: `${index}`,
    }));
    expect(normalizeQueueData({ items, index: 0 })).toBeNull();

    const valid = normalizeQueueData({ items: items.slice(0, 3), index: 99 });
    expect(valid?.index).toBe(2);
    expect(normalizeQueueData({ items: [], index: 5 })?.index).toBe(0);
    expect(normalizeQueueData({ items: [], index: -3 })?.index).toBe(0);
    expect(normalizeQueueData({ items: [{ url: 'ftp://x' }] })).toBeNull();
    expect(normalizeQueueData({ items: 'nope' })).toBeNull();
  });

  it('сохраняет выбор плеера без подписанных параметров URL и отклоняет повреждённый путь', () => {
    const player = [{ url: 'https://player.example/embed?token=other-device#fragment', index: 0 }];
    expect(normalizeQueueItem({ url: 'https://film.example/123', player })?.player)
      .toEqual([{ url: 'https://player.example/embed', index: 0 }]);
    expect(normalizeSitePlayer([])).toEqual([]);
    for (const invalid of [[{ url: 'javascript:alert(1)', index: 0 }], [{ url: 'https://player.example/', index: -1 }],
      [{ url: 'https://user:password@player.example/', index: 0 }], Array(5).fill(player[0]), 'player2']) {
      expect(normalizeQueueItem({ url: 'https://film.example/123', player: invalid })).toBeNull();
    }
    const intent: BrowseQueueIntent = { href: 'https://film.example/123', action: 'watch', expiresAt: 2000 };
    expect(confirmedBrowseItem(intent, { event: 'selected', found: true, href: intent.href, player }, 'Фильм', 1)?.player)
      .toEqual([{ url: 'https://player.example/embed', index: 0 }]);
  });

  it('различает два плеера одной страницы в очереди и при переходе к следующему', () => {
    const first = { url: 'https://film.example/123', title: 'Фильм', player: [] };
    const second = { ...first, player: [{ url: 'https://player.example/embed', index: 0 }] };
    expect(appendSiteQueueItem([first], second)).toEqual({ status: 'added', items: [first, second] });
    expect(appendSiteQueueItem([first, second], second)).toEqual({ status: 'duplicate' });
    expect(siteQueueIndex([first, second], first.url, second.player)).toBe(1);
    expect(nextSiteQueueIndex([first, second], first.url, first.player)).toBe(1);
    expect(nextSiteQueueIndex([first, second], first.url, second.player)).toBe(-1);
  });
});

const FIRST = { url: 'https://youtu.be/first?t=10', title: 'Первое видео' };
const SECOND = { url: 'https://example.com/watch?id=second', title: 'Второе видео' };
const THIRD = { url: 'https://example.com/watch?id=third', title: 'Третье видео' };
const FIRST_MOBILE = 'https://m.youtube.com/watch?v=first';
const VIDEO_SAMPLE = { time: 90, playing: true, duration: 300, rate: 1.5 };

function queueEvent(items: QueueItem[], index: number): RoomEvent {
  return { type: 'queue', items, index };
}

function queueEvents(events: RoomEvent[]) {
  return events.filter((event) => event.type === 'queue');
}

class QueueChannel implements Channel {
  readonly strategy = 'test';
  readonly peers = new Map<string, QueueChannel>();
  onPeerJoin: Channel['onPeerJoin'] = null;
  onPeerLeave: Channel['onPeerLeave'] = null;
  onMessage: Channel['onMessage'] = null;
  onBlobMessage: Channel['onBlobMessage'] = null;
  onPeerStream: Channel['onPeerStream'] = null;
  beforeSend?: (message: Envelope) => void;

  constructor(readonly selfId: string) {}

  send(data: unknown, to?: string): void {
    this.beforeSend?.(data as Envelope);
    const targets = to ? [this.peers.get(to)] : [...this.peers.values()];
    for (const peer of targets) peer?.onMessage?.(structuredClone(data), this.selfId);
  }

  sendBlob(): void {}
  knownPeers(): string[] { return [...this.peers.keys()]; }
  relayCount(): number { return 1; }

  link(peer: QueueChannel): void {
    this.peers.set(peer.selfId, peer);
    peer.peers.set(this.selfId, this);
    this.onPeerJoin?.(peer.selfId);
    peer.onPeerJoin?.(this.selfId);
  }

  unlink(peer: QueueChannel): void {
    if (this.peers.delete(peer.selfId)) this.onPeerLeave?.(peer.selfId);
    if (peer.peers.delete(this.selfId)) peer.onPeerLeave?.(this.selfId);
  }

  leave(): void {
    for (const peer of this.peers.values()) this.unlink(peer);
  }
}

const code = generateRoomCode(new Uint8Array([1, 2, 3, 4, 5, 6]));

async function participant(selfId: string, role: RoomRole, mode: RoomMode = 'site', knock = false, now?: () => number) {
  const channel = new QueueChannel(selfId);
  const events: RoomEvent[] = [];
  const client = new RoomClient({
    code,
    role,
    mode,
    identity: await createIdentity(),
    profile: { name: selfId, color: '#6ff0c4' },
    connect: async () => channel,
    onEvent: (event) => events.push(event),
    meta: { knock },
    now,
    autoTimers: false,
  });
  await client.start();
  return { events, client, channel };
}

describe('Очередь сайта: порядок и подтверждение', () => {
  it('добавляет в конец, не переставляет дубликат и не вытесняет элементы из полной очереди', () => {
    expect(appendSiteQueueItem([FIRST, SECOND], { ...THIRD, title: ' Третье видео ' }))
      .toEqual({ status: 'added', items: [FIRST, SECOND, THIRD] });
    expect(appendSiteQueueItem([FIRST, SECOND], { url: FIRST_MOBILE, title: 'Дубль' }))
      .toEqual({ status: 'duplicate' });
    const full = Array.from({ length: QUEUE_MAX }, (_, n) => ({ ...FIRST, url: `https://youtu.be/video-${n}` }));
    expect(appendSiteQueueItem(full, SECOND)).toEqual({ status: 'full' });
    expect(appendSiteQueueItem([], { url: 'blob:https://example.com/clip', title: 'Блоб' }))
      .toEqual({ status: 'invalid' });
  });

  it('после редиректа YouTube выбирает следующий, после внешнего видео — первый, после последнего — ничего', () => {
    const items = [FIRST, SECOND, THIRD];
    expect(siteQueueIndex(items, FIRST_MOBILE)).toBe(0);
    expect(nextSiteQueueIndex(items, FIRST_MOBILE)).toBe(1);
    expect(nextSiteQueueIndex([SECOND, THIRD], 'https://example.com/watch?id=outside')).toBe(0);
    expect(nextSiteQueueIndex([SECOND, THIRD], SECOND.url)).toBe(1);
    expect(nextSiteQueueIndex(items, THIRD.url)).toBe(-1);
    expect(nextSiteQueueIndex([], THIRD.url)).toBe(-1);
    expect(siteQueueIndex(items, 'https://example.com/watch?id=second#another-video')).toBe(-1);
  });

  it('принимает только явный ответ хука для запрошенной страницы до истечения ожидания', () => {
    const intent: BrowseQueueIntent = { action: 'queue', href: FIRST_MOBILE, expiresAt: 2000 };
    const selected = { event: 'selected', href: FIRST_MOBILE, found: true, src: 'blob:video-src' };
    expect(confirmedBrowseItem(intent, selected, FIRST.title, 1000)).toEqual({ ...FIRST, url: FIRST_MOBILE });
    expect(confirmedBrowseItem(null, selected, FIRST.title, 1000)).toBeNull();
    expect(confirmedBrowseItem(intent, { ...selected, event: 'playing' }, FIRST.title, 1000)).toBeNull();
    expect(confirmedBrowseItem(intent, { ...selected, href: SECOND.url }, FIRST.title, 1000)).toBeNull();
    expect(confirmedBrowseItem(intent, { ...selected, found: false }, FIRST.title, 1000)).toBeNull();
    expect(confirmedBrowseItem(intent, selected, FIRST.title, 3000)).toBeNull();
  });

  it('оставляет кнопку закрытия гостю, но не действия редактирования, и выделяет одну строку', () => {
    const noop = () => undefined;
    const props = {
      open: true, items: [FIRST, SECOND], activeIndex: 1, canAddCurrent: true,
      onClose: noop, onPlay: noop, onRemove: noop, onAddCurrent: noop, onClear: noop,
    };
    const guest = renderToStaticMarkup(createElement(RoomQueue, { ...props, canEdit: false }));
    expect(guest).toContain('data-hw-region="queue"');
    expect(guest).toContain('data-hw-block');
    expect(guest).toContain('Закрыть очередь');
    expect(guest).not.toContain('Смотреть');
    expect(guest).not.toContain('Добавить текущее видео');
    expect(guest.match(/aria-current="true"/g)).toHaveLength(1);
    const host = renderToStaticMarkup(createElement(RoomQueue, { ...props, canEdit: true }));
    expect(host).toContain(`Смотреть ${SECOND.title}`);
    expect(host).toContain('Добавить текущее видео');
  });
});

describe('RoomClient: синхронизация очереди сайта', () => {
  it('удаляет видео после начала воспроизведения у хоста, гостей и поздно вошедших', async () => {
    const host = await participant('host', 'host');
    const guest = await participant('guest', 'guest');
    host.client.publishQueue([FIRST, SECOND, THIRD], 0);
    host.channel.link(guest.channel);
    await vi.waitFor(() => expect(guest.client.phase).toBe('joined'));

    expect(host.client.selectQueueItem(1)).toEqual(SECOND);
    expect(host.client.confirmQueuePlayback()).toBe(false);
    expect(queueEvents(host.events).at(-1)).toEqual(queueEvent([FIRST, SECOND, THIRD], 1));
    host.client.publishAction({ kind: 'play' }, VIDEO_SAMPLE);
    expect(guest.client.confirmQueuePlayback()).toBe(false);
    expect(host.client.confirmQueuePlayback()).toBe(true);
    expect(host.client.confirmQueuePlayback()).toBe(false);
    expect(host.client.playback.src.url).toBe(SECOND.url);
    expect(host.client.playback.playing).toBe(true);
    await vi.waitFor(() => expect(queueEvents(guest.events).at(-1)).toEqual(queueEvent([FIRST, THIRD], 0)));
    expect(nextSiteQueueIndex([FIRST, THIRD], SECOND.url)).toBe(0);

    const late = await participant('late', 'guest');
    host.channel.link(late.channel);
    await vi.waitFor(() => expect(queueEvents(late.events).at(-1)).toEqual(queueEvent([FIRST, THIRD], 0)));
    await Promise.all([host.client.stop(), guest.client.stop(), late.client.stop()]);
  });

  it('при одинаковом адресе удаляет только запущенный плеер, включая последний элемент', async () => {
    const host = await participant('host', 'host');
    const first = { url: 'https://film.example/123', title: 'Первый плеер', player: [] };
    const second = { ...first, title: 'Второй плеер', player: [{ url: 'https://player.example/embed', index: 0 }] };
    host.client.publishQueue([first, second], 0);
    host.client.selectQueueItem(1);
    host.client.publishAction({ kind: 'play' }, VIDEO_SAMPLE);
    expect(host.client.confirmQueuePlayback()).toBe(true);
    expect(queueEvents(host.events).at(-1)).toEqual(queueEvent([first], 0));
    host.client.selectQueueItem(0);
    host.client.publishAction({ kind: 'play' }, VIDEO_SAMPLE);
    expect(host.client.confirmQueuePlayback()).toBe(true);
    expect(queueEvents(host.events).at(-1)).toEqual(queueEvent([], 0));
    await host.client.stop();
  });

  it('передаёт выбор обоих плееров при том же URL, включая поздний вход и смену очереди', async () => {
    const host = await participant('host', 'host');
    const player = [{ url: 'https://player.example/embed', index: 0 }];
    const first = { url: 'https://film.example/123', title: 'Первый плеер', player: [] };
    const second = { ...first, title: 'Второй плеер', player };
    host.client.publishQueue([first, second], 1);
    host.client.selectQueueItem(1);
    const guest = await participant('guest', 'guest');
    host.channel.link(guest.channel);
    await vi.waitFor(() => expect(guest.client.playback.src.player).toEqual(player));
    expect(queueEvents(guest.events).at(-1)).toEqual(queueEvent([first, second], 1));
    host.client.selectQueueItem(0);
    await vi.waitFor(() => expect(guest.client.playback.src.player).toEqual([]));
    expect(guest.client.playback.src.url).toBe(first.url);
    host.client.selectQueueItem(1);
    await vi.waitFor(() => expect(guest.client.playback.src.player).toEqual(player));
    await host.client.stop();
    await guest.client.stop();
  });
  it('при смене страницы не наследует время, скорость и длительность предыдущего ролика', async () => {
    const host = await participant('host', 'host');
    host.client.publishSource({ mode: 'site', url: FIRST.url, duration: 300 }, VIDEO_SAMPLE);
    host.client.publishSiteUrl(SECOND.url);
    expect(host.client.playback).toMatchObject({
      playing: false, t: 0, rate: 1, src: { url: SECOND.url, duration: 0 },
    });
  });

  it('поздний гость и повторная синхронизация не возвращают позицию к последней кнопке play', async () => {
    let clock = Date.now();
    const now = () => clock;
    const host = await participant('host', 'host', 'site', false, now);
    host.client.publishSource({ mode: 'site', url: FIRST.url, duration: 300 }, VIDEO_SAMPLE);
    host.client.publishAction({ kind: 'rate', rate: VIDEO_SAMPLE.rate }, VIDEO_SAMPLE);
    clock += 2000;
    // Плеер сообщил актуальную позицию; отличие от проекции означает буферизацию.
    host.client.checkCorrection({ ...VIDEO_SAMPLE, time: 91 });
    const guest = await participant('guest', 'guest', 'site', false, now);
    clock += 2000;
    host.channel.link(guest.channel);
    await vi.waitFor(() => expect(guest.client.phase).toBe('joined'));
    expect(guest.client.playback.t).toBe(94);
    const seq = guest.client.playback.seq;

    clock += 6000;
    host.client.checkCorrection({ ...VIDEO_SAMPLE, time: 102 });
    guest.client.requestResync();
    await vi.waitFor(() => expect(guest.client.playback.t).toBe(102));
    expect(guest.client.playback.seq).toBe(seq);
  });

  it('применяет первую команду участника, который перехватил управление', async () => {
    const host = await participant('host', 'host');
    const guest = await participant('guest', 'guest');
    host.channel.link(guest.channel);
    await vi.waitFor(() => expect(guest.client.phase).toBe('joined'));
    guest.client.publishAction({ kind: 'seek', t: 42 }, { ...VIDEO_SAMPLE, playing: false, time: 42 });
    await vi.waitFor(() => expect(host.events).toContainEqual({
      type: 'command', action: { kind: 'seek', t: 42 }, from: guest.client.selfUserId,
    }));
    expect(host.client.playback.t).toBe(42);
  });

  it('после welcome отдаёт уже обновлённую очередь и выбранный во время входа источник', async () => {
    const host = await participant('host', 'host');
    const guest = await participant('guest', 'guest');
    host.client.publishQueue([FIRST, SECOND], 0);
    host.client.publishSource({ mode: 'site', url: FIRST.url, duration: 300 }, VIDEO_SAMPLE);
    host.channel.beforeSend = (envelope) => {
      if (envelope.t !== 'welcome') return;
      host.channel.beforeSend = undefined;
      host.client.selectQueueItem(1);
    };
    host.channel.link(guest.channel);

    await vi.waitFor(() => {
      expect(guest.client.phase).toBe('joined');
      expect(queueEvents(guest.events)).toEqual([queueEvent([FIRST, SECOND], 1)]);
      expect(guest.client.playback).toMatchObject({
        playing: false, t: 0, rate: 1, src: { url: SECOND.url, duration: 0 },
      });
    });
    expect(guest.events.findIndex((event) => event.type === 'queue'))
      .toBeGreaterThan(guest.events.findIndex((event) => event.type === 'joined'));
  });

  it('не раскрывает очередь до принятия стука; после переподключения повторяет даже пустой снимок', async () => {
    const host = await participant('host', 'host', 'site', true);
    const guest = await participant('guest', 'guest');
    const delivered: string[] = [];
    host.channel.beforeSend = (envelope) => delivered.push(envelope.t);
    host.client.publishQueue([FIRST], 0);
    host.channel.link(guest.channel);
    await vi.waitFor(() => expect(host.client.joinRequests).toHaveLength(1));
    host.client.publishQueue([FIRST, SECOND], 1);
    expect(delivered).not.toContain('queue');
    expect(host.client.acceptJoin(guest.client.selfUserId)).toBe(true);
    await vi.waitFor(() => expect(queueEvents(guest.events)).toEqual([queueEvent([FIRST, SECOND], 1)]));

    await guest.client.stop();
    await vi.waitFor(() => expect(host.client.memberList).toHaveLength(1));
    host.client.publishQueue([], 0);
    const rejoined = await participant('guest-again', 'guest');
    host.channel.link(rejoined.channel);
    await vi.waitFor(() => expect(host.client.joinRequests).toHaveLength(1));
    expect(host.client.acceptJoin(rejoined.client.selfUserId)).toBe(true);
    await vi.waitFor(() => expect(queueEvents(rejoined.events)).toEqual([queueEvent([], 0)]));
  });

  it('игнорирует действия гостя; после передачи новый хост сохраняет очередь и играет из неё', async () => {
    const host = await participant('host', 'host');
    const guest = await participant('guest', 'guest');
    host.client.publishQueue([FIRST, SECOND], 0);
    host.channel.link(guest.channel);
    await vi.waitFor(() => expect(queueEvents(guest.events)).toEqual([queueEvent([FIRST, SECOND], 0)]));

    expect(guest.client.publishQueue([THIRD], 0)).toBe(false);
    expect(guest.client.selectQueueItem(1)).toBeNull();
    guest.channel.send(createEnvelope('queue', { items: [THIRD], index: 0 }, guest.client.selfUserId, code));
    await host.client.whenIdle();
    expect(queueEvents(host.events)).toEqual([queueEvent([FIRST, SECOND], 0)]);

    expect(host.client.transferHost(guest.client.selfUserId)).toBe(true);
    await vi.waitFor(() => expect(guest.client.selfIsHost).toBe(true));
    expect(host.client.publishQueue([THIRD], 0)).toBe(false);
    expect(guest.client.selectQueueItem(1)).toEqual(SECOND);
    await vi.waitFor(() => expect(host.client.playback.src.url).toBe(SECOND.url));
    expect(queueEvents(host.events).at(-1)).toEqual(queueEvent([FIRST, SECOND], 1));
  });

  it.each(['local', 'stream'] as const)('не включает очередь для режима %s', async (mode) => {
    const host = await participant('host', 'host', mode);
    expect(host.client.publishQueue([FIRST], 0)).toBe(false);
    expect(host.client.selectQueueItem(0)).toBeNull();
    expect(queueEvents(host.events)).toEqual([]);
  });
});
