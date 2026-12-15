import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { ChatDock } from './ChatDock';
import { ChatPanel } from './ChatPanel';
import { QUICK_REACTIONS } from './emoji';

const noop = () => undefined;

it('shows admission as a separate event with time and no author bubble', () => {
  const ts = new Date(2026, 11, 12, 14, 35).getTime();
  const html = renderToStaticMarkup(<ChatPanel
    messages={[{ id: 'join', from: 'anna', name: 'Анна', color: '#fff', ts, kind: 'text', system: true,
      text: 'К комнате присоединился участник Анна' }]}
    images={{}} typingNames={[]} draft="" emojiOpen={false} recents={[]}
    saveHistory={false} notice={null} canSend onDraft={noop} onSend={noop} onRetry={noop}
    onCancelTransfer={noop} onOpenImage={noop} onEmoji={noop} onReact={noop} onToggleEmoji={noop} onToggleSaveHistory={noop}
  />);
  expect(html).toContain('hw-chat-event');
  expect(html).toContain('Анна');
  expect(html).toContain('14:35');
  expect(html).not.toContain('class="hw-bubble');
});

it('renders a cancel action for a pending chat photo', () => {
  const html = renderToStaticMarkup(<ChatPanel
    messages={[{ id: 'p', from: 'a', name: 'Peer', color: '#6ff0c4', ts: 1, kind: 'image', imageId: 'p' }]}
    images={{}} typingNames={[]} draft="" emojiOpen={false} recents={[]} saveHistory={false} notice={null}
    canSend onDraft={noop} onSend={noop} onRetry={noop} onCancelTransfer={noop} onOpenImage={noop}
    onEmoji={noop} onReact={noop} onToggleEmoji={noop} onToggleSaveHistory={noop} />);
  expect(html).toContain('Передача фото…');
  expect(html).toContain('Отмена');
});

it('помечает загруженное фото для показа без пузырька и сохраняет время и открытие', () => {
  const html = renderToStaticMarkup(<ChatPanel
    messages={[{ id: 'p', from: 'a', name: 'Аня', color: '#6ff0c4', ts: 1, kind: 'image', imageId: 'p' }]}
    images={{ p: 'blob:photo' }} typingNames={[]} draft="" emojiOpen={false} recents={[]}
    saveHistory={false} notice={null} canSend onDraft={noop} onSend={noop} onRetry={noop}
    onCancelTransfer={noop} onOpenImage={noop} onEmoji={noop} onReact={noop} onToggleEmoji={noop} onToggleSaveHistory={noop}
  />);
  expect(html).toContain('hw-bubble--photo');
  expect(html).toContain('aria-label="Открыть фото"');
  expect(html).toContain('class="hw-msg-time"');
  expect(html).toContain('src="blob:photo"');
});

it.each([false, true])('оставляет в шапке чата только переключатель истории (сохранение=%s)', (saveHistory) => {
  const html = renderToStaticMarkup(
    <ChatPanel
      messages={[]} images={{}} typingNames={[]}
      draft="" emojiOpen={false} recents={[]} saveHistory={saveHistory} notice={null} canSend
      onDraft={noop} onSend={noop} onRetry={noop} onCancelTransfer={noop} onOpenImage={noop}
      onEmoji={noop} onReact={noop} onToggleEmoji={noop} onToggleSaveHistory={noop}
    />,
  );
  const header = html.match(/<header\b[^>]*>.*?<\/header>/)?.[0] ?? '';
  expect(html).toContain('data-hw-region="chat"');
  expect(header).toContain('<strong>Чат комнаты</strong>');
  expect(header.match(/<button\b/g)).toHaveLength(1);
  expect(header).toContain('aria-label="Сохранять историю чата"');
  expect(header).toContain(`aria-pressed="${saveHistory}"`);
});

it('сохраняет панель эмодзи и быстрые реакции в основном чате', () => {
  const html = renderToStaticMarkup(
    <ChatPanel
      messages={[]} images={{}} typingNames={[]}
      draft="" emojiOpen recents={['😀']} saveHistory={false} notice={null} canSend
      onDraft={noop} onSend={noop} onRetry={noop} onCancelTransfer={noop} onOpenImage={noop}
      onEmoji={noop} onReact={noop} onToggleEmoji={noop} onToggleSaveHistory={noop}
    />,
  );
  expect(html).toContain('data-hw-region="emojipanel"');
  expect(html).toContain('aria-label="Эмодзи"');
  expect(html).toContain('aria-label="Эмодзи 😀"');
  const reactions = html.match(/<div class="hw-reactionsrow".*?<\/div>/)?.[0] ?? '';
  expect(reactions).toContain('aria-label="Реакции на видео"');
  expect(reactions.match(/<button\b/g)).toHaveLength(QUICK_REACTIONS.length);
});

it.each([
  { active: false, muted: false, status: 'Голосовой чат', label: 'Включить голос' },
  { active: true, muted: false, status: 'Вас слышат участники', label: 'Выключить микрофон' },
  { active: true, muted: true, status: 'Микрофон выключен', label: 'Включить микрофон' },
])('показывает состояние голоса: $status', ({ active, muted, status, label }) => {
  const html = renderToStaticMarkup(
    <ChatDock
      voice={{ supported: true, active, muted, level: 0, speaking: [], busy: false, canStart: true }}
      onToggleMic={noop}
    />,
  );
  expect(html).toContain('data-hw-region="chatdock"');
  expect(html).toContain(status);
  expect(html.match(/<button\b/g)).toHaveLength(1);
  expect(html).toContain(`aria-label="${label}"`);
  expect(html).not.toContain('data-hw-region="reactions"');
});

it.each(['loading', 'missing'] as const)('does not offer to cancel a cached photo (%s)', (historyPhoto) => {
  const html = renderToStaticMarkup(<ChatPanel
    messages={[{ id: 'p', from: 'a', name: 'Peer', color: '#6ff0c4', ts: 1, kind: 'image', imageId: 'p', historyPhoto }]}
    images={{}} typingNames={[]} draft="" emojiOpen={false} recents={[]} saveHistory={false} notice={null}
    canSend onDraft={noop} onSend={noop} onRetry={noop} onCancelTransfer={noop} onOpenImage={noop}
    onEmoji={noop} onReact={noop} onToggleEmoji={noop} onToggleSaveHistory={noop} />);
  expect(html).toContain(historyPhoto === 'missing' ? 'Фото больше нет в кэше' : 'Загрузка фото…');
  expect(html).not.toContain('Отмена');
});
