import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ComponentProps } from 'react';
import { ModerationPanel } from './ModerationPanel';
import { RoomBar } from './RoomBar';

const noop = () => undefined;
const title = 'Наша длинная комната для совместного просмотра';
const members = Array.from({ length: 6 }, (_, index) => ({
  userId: `user-${index}`,
  peerId: `peer-${index}`,
  name: `Участник с длинным именем ${index + 1}`,
  color: '#6ff0c4',
  host: index === 0,
  joinedAt: index,
}));
const roomBarProps = {
  code: 'R23456789ABCD', title, memberCount: members.length, limit: 6, phase: 'joined',
  pendingCount: 1, hint: null, error: null, pipAvailable: true,
  onLeave: noop, onCopy: noop, onResync: noop, onOpenMembers: noop, onPip: noop,
} satisfies ComponentProps<typeof RoomBar>;
const moderationProps = {
  open: true, title, members, limit: 6, selfUserId: 'user-0', hostUserId: 'user-0', driverId: 'user-1',
  canModerate: true, mode: 'site', phase: 'joined', strategy: 'nostr', peerCount: 5, hint: null, error: null,
  closed: true, relayRoom: false, knock: true, pendingCount: 0,
  onClose: noop, onKick: noop, onBan: noop, onMute: noop, onTransfer: noop, onMeta: noop, onCloseRoom: noop,
} satisfies ComponentProps<typeof ModerationPanel>;

const button = (html: string, label: string) => html.match(new RegExp(`<button\\b[^>]*aria-label="${label}"[^>]*>`))?.[0];
const capacity = (html: string) => html.match(/<label class="hw-create-row"><span>Участников<\/span>(<select\b[^>]*>.*?<\/select>)<\/label>/)?.[1];

const resyncLabel = 'Запросить состояние у ведущего';
const pipLabel = 'Смотреть в маленьком окне';

describe('шапка комнаты', () => {
  it.each(['ABC234', 'R23456789ABCD'])('оставляет полный код %s, пять действий, название и число участников', (code) => {
    const html = renderToStaticMarkup(<RoomBar {...roomBarProps} code={code} />);
    expect(html).toContain('data-hw-region="roombar"');
    expect(html.match(/<button\b/g)).toHaveLength(5);
    expect(html).toContain(`<strong>${code}</strong>`);
    expect(html).toMatch(/<div class="hw-roombar-summary">.*<\/h1>.*class="hw-roomphase" role="status"/);
    expect(html).toContain(`title="${title}">${title}</h1>`);
    expect(html).toContain('В комнате');
    expect(html).toContain('aria-hidden="true">6/6</span>');
    expect(html).not.toContain('<ul');
    for (const member of members) expect(html).not.toContain(member.name);
    expect(button(html, `Скопировать ссылку на комнату, код ${code}`)).toBeDefined();
    expect(button(html, 'Участники и сведения о комнате: 6 из 6, стучатся: 1')).toContain('aria-haspopup="dialog"');
    expect(button(html, 'Выйти из комнаты')).toBeDefined();
    expect(button(html, resyncLabel)).toBeDefined();
    expect(button(html, resyncLabel)).not.toContain('disabled');
    expect(button(html, pipLabel)).toBeDefined();
    expect(button(html, pipLabel)).not.toContain('disabled');
  });

  it.each(['', `Комната ${roomBarProps.code}`])('не занимает вторую строку стандартным названием %s', (title) => {
    const html = renderToStaticMarkup(<RoomBar {...roomBarProps} title={title} hint="В комнате пока нет других участников." />);
    expect(html).toContain(`<strong>${roomBarProps.code}</strong>`);
    expect(html).toContain('role="status">В комнате');
    expect(html).not.toContain('hw-roombar-summary');
    expect(html).not.toContain(`Комната ${roomBarProps.code}`);
    expect(html).not.toContain('КОД');
  });

  it('показывает переподключение и не убирает недоступные действия', () => {
    const html = renderToStaticMarkup(<RoomBar {...roomBarProps} title="" phase="reconnecting" hint="Повторим подключение через 2 с…" />);
    expect(html).not.toContain(`Комната ${roomBarProps.code}`);
    expect(html).toContain('Переподключение');
    expect(html).toContain('Повторим подключение через 2 с…');
    expect(html).toContain('aria-hidden="true">6/6</span>');
    expect(button(html, resyncLabel)).toContain('disabled');
    expect(button(html, pipLabel)).toContain('disabled');
  });

  it('отдаёт ошибке приоритет над подсказкой без дополнительной строки', () => {
    const html = renderToStaticMarkup(<RoomBar {...roomBarProps} error="Соединение потеряно" hint="Ожидаем ответа" />);
    expect(html).toMatch(/class="hw-roomphase is-error" role="status".*Соединение потеряно/);
    expect(html).not.toContain('Ожидаем ответа');
  });
});

describe('панель участников', () => {
  it('показывает гостям полное название, всех участников, ведущего и подробности связи', () => {
    const hint = 'Ждём подтверждения подключения от хоста.';
    const error = 'Не удалось договориться с узлом для повторного подключения.';
    const html = renderToStaticMarkup(
      <ModerationPanel {...moderationProps} canModerate={false} relayRoom peerCount={0} hint={hint} error={error} />,
    );
    expect(html).toContain('aria-label="Сведения о комнате"');
    expect(html).toContain(`<h3 class="hw-roomdetails-title" dir="auto">${title}</h3>`);
    expect(html).toContain('В комнате · реле · ждём второго');
    expect(html).toContain('закрытая');
    expect(html).toContain('стук');
    expect(html).toContain(hint);
    expect(html).toContain(`<p class="hw-roomhint is-error">${error}</p>`);
    for (const member of members) expect(html).toContain(`<strong>${member.name}</strong>`);
    expect(html).toContain('хост</span>');
    expect(html).toContain('>ведёт</span>');
    expect(html).not.toContain('Диагностика');
  });

  it('переносит отладку и кнопку зон касания в отдельный раздел', () => {
    const html = renderToStaticMarkup(
      <ModerationPanel {...moderationProps} diagnostics={{ seq: 123, drift: 0.5, onShowZones: noop }} />,
    );
    expect(html).toContain('<summary>Диагностика</summary>');
    expect(html).toContain('seq 123');
    expect(html).toContain('drift 0.50 с');
    expect(html).toContain('Зоны касания');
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
