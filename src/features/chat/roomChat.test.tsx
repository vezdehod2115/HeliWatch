import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { ChatDock } from './ChatDock';
import { ChatPanel } from './ChatPanel';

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

it('показывает последнее сообщение без кнопки открытия чата', () => {
  const html = renderToStaticMarkup(
    <ChatDock
      lastMessage={{ id: 'm', from: 'guest', name: 'Гость', color: '#6ff0c4', ts: 1, kind: 'text', text: 'Привет' }}
      reactionsOpen={false} canSend
      voice={{ supported: true, active: false, muted: false, level: 0, speaking: [], busy: false, canStart: true }}
      onToggleReactions={noop} onReaction={noop} onToggleMic={noop}
    />,
  );
  expect(html).toContain('<div class="hw-lastmsg">');
  expect(html).toContain('Привет');
  expect(html.match(/<button\b/g)).toHaveLength(2);
  expect(html).toContain('aria-label="Включить голос"');
  expect(html).toContain('aria-label="Быстрые реакции"');
});
