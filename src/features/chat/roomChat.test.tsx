import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { ChatMessage } from '../../net/protocol';
import { ChatDock } from './ChatDock';
import { ChatPanel } from './ChatPanel';
import { QUICK_REACTIONS } from './emoji';

const noop = () => undefined;

it.each([false, true])('оставляет в шапке чата только переключатель истории (сохранение=%s)', (saveHistory) => {
  const html = renderToStaticMarkup(
    <ChatPanel
      messages={[]} images={{}} transfers={{}} typingNames={[]}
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
      messages={[]} images={{}} transfers={{}} typingNames={[]}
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

const message: ChatMessage = {
  id: 'm', from: 'guest', name: 'Гость', color: '#6ff0c4', ts: 1, kind: 'text', text: 'Привет',
};

it.each([null, message])('показывает в нижнем доке только микрофон и превью чата (%s)', (lastMessage) => {
  const html = renderToStaticMarkup(
    <ChatDock
      lastMessage={lastMessage}
      voice={{ supported: true, active: false, muted: false, level: 0, speaking: [], busy: false, canStart: true }}
      onToggleMic={noop}
    />,
  );
  expect(html).toContain('data-hw-region="chatdock"');
  expect(html).toContain(lastMessage ? 'Привет' : 'Чат комнаты — напишите первым');
  expect(html.match(/<button\b/g)).toHaveLength(1);
  expect(html).toContain('aria-label="Включить голос"');
  expect(html).not.toContain('data-hw-region="reactions"');
});
