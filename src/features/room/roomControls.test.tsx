import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ComponentProps } from 'react';
import { ModerationPanel } from './ModerationPanel';
import { RoomBar } from './RoomBar';

const noop = () => undefined;
const title = 'Наша длинная комната для совместного просмотра';
const memberName = 'Участник с длинным именем';
const members = [{ userId: 'host', peerId: 'peer', name: memberName, color: '#6ff0c4', host: true, joinedAt: 0 }];
const roomBarProps = {
  code: 'R23456789ABCD', title, members, limit: 6, role: 'host', mode: 'site', phase: 'joined', strategy: 'nostr', peerCount: 0,
  closed: true, knock: true, pendingCount: 1, selfUserId: 'host', hostUserId: 'host', driverId: 'host', seq: 0, drift: null,
  hint: null, error: null, zonesOpen: false, pipAvailable: true,
  onLeave: noop, onCopy: noop, onResync: noop, onToggleZones: noop, onOpenMembers: noop, onPip: noop,
} satisfies ComponentProps<typeof RoomBar>;
const moderationProps = {
  open: true, title, members, limit: 6, selfUserId: 'host', hostUserId: 'host', canModerate: true, mode: 'site',
  closed: true, relayRoom: false, knock: true, pendingCount: 0,
  onClose: noop, onKick: noop, onBan: noop, onMute: noop, onTransfer: noop, onMeta: noop, onCloseRoom: noop,
} satisfies ComponentProps<typeof ModerationPanel>;

const button = (html: string, label: string) => html.match(new RegExp(`<button\\b[^>]*aria-label="${label}"[^>]*>`))?.[0];
const capacity = (html: string) => html.match(/<label class="hw-create-row"><span>Участников<\/span>(<select\b[^>]*>.*?<\/select>)<\/label>/)?.[1];

describe('шапка комнаты', () => {
  it('отделяет полные название и состояние от действий, сохраняет список и отметки участников', () => {
    const html = renderToStaticMarkup(<RoomBar {...roomBarProps} />);
    expect(html).toMatch(/<div class="hw-roombar-summary">.*<\/h1>.*class="hw-roomphase"/);
    expect(html).toContain(`<h1 class="hw-roomtitle">${title}</h1>`);
    expect(html).toContain('В комнате · 1/6');
    expect(html).toContain('<ul class="hw-members" role="list" aria-label="Участники комнаты">');
    expect(html).toContain(`<span class="hw-member-name">${memberName}</span>`);
    expect(html).toContain('<span class="hw-member-host">хост</span>');
    expect(html).toContain('<span class="hw-member-driver">ведёт</span>');
    expect(button(html, `Скопировать ссылку на комнату, код ${roomBarProps.code}`)).toBeDefined();
    expect(button(html, 'Участники и модерация')).toContain('title="Стучатся: 1"');
    expect(button(html, 'Выйти из комнаты')).toBeDefined();
  });

  it('показывает состояние переподключения и сохраняет недоступные действия на своих местах', () => {
    const html = renderToStaticMarkup(<RoomBar {...roomBarProps} title="" phase="reconnecting" />);
    expect(html).toContain(`Комната ${roomBarProps.code}`);
    expect(html).toContain('Переподключение');
    expect(html).not.toContain('1/6');
    expect(button(html, 'Запросить состояние у ведущего')).toContain('disabled');
    expect(button(html, 'Смотреть в маленьком окне')).toContain('disabled');
  });
});

describe('лимит участников', () => {
  it('связывает видимую подпись с нативным полем и показывает выбранный лимит', () => {
    const select = capacity(renderToStaticMarkup(<ModerationPanel {...moderationProps} />));
    expect(select).toContain('<select class="hw-field">');
    expect(select?.match(/<option\b/g)).toHaveLength(5);
    expect(select).toContain('<option value="6" selected="">6</option>');
  });

  it('не позволяет менять лимит при раздаче и не показывает поле гостям', () => {
    const stream = renderToStaticMarkup(<ModerationPanel {...moderationProps} mode="stream" limit={3} />);
    const guest = renderToStaticMarkup(<ModerationPanel {...moderationProps} canModerate={false} />);
    expect(capacity(stream)).toContain('<select class="hw-field" disabled="">');
    expect(capacity(stream)).toContain('<option value="3" selected="">3</option>');
    expect(guest).not.toContain('<select');
  });
});
