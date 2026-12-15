import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { useSiteQuality, type SiteQualityController } from '../../src/features/site/quality/useSiteQuality';
import type { SiteEvent } from '../../src/features/site/types';
import type { SiteQualityPreference } from '../../src/net/protocol';
import { FloatingReactions } from '../../src/features/chat/Reactions';
import { ChatPanel } from '../../src/features/chat/ChatPanel';
import { RoomChat } from '../../src/features/chat/RoomChat';
import { RoomVoiceDock } from '../../src/features/chat/ChatDock';
import { createStore } from 'zustand/vanilla';
const level = createStore(() => 0);
import { useChatStore } from '../../src/stores/chat';
import type { ChatMessage } from '../../src/net/protocol';

// Run with pnpm dev, then open /scripts/regression/ in Chromium.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const commands: Array<Record<string, unknown>> = [];
Object.assign(window, { __TAURI_INTERNALS__: { invoke: async (_: string, args: Record<string, unknown>) => {
  commands.push(args); return true;
} } });
const root = createRoot(document.getElementById('root')!);
let controller: SiteQualityController;
let listener: (event: SiteEvent) => void;
const onEvent = (next: typeof listener) => { listener = next; return () => {}; };
const published: SiteQualityPreference[] = [];
const onSelect = (value: SiteQualityPreference) => published.push(value);
const options = [{ id: 'high', label: '720p · 4 Mbps' }, { id: 'low', label: '720p · 2 Mbps' },
  { id: 'full', label: '1080p' }, { id: 'auto', label: 'Авто' }];
function Probe({ preference, pageUrl = 'https://example.com/a' }: { preference?: SiteQualityPreference; pageUrl?: string }) {
  controller = useSiteQuality({ enabled: true, pageUrl, onEvent, shared: true, canSelect: true, preference, onSelect });
  return <span>{controller.open ? 'open' : 'closed'}</span>;
}
function assert(ok: unknown, message: string) { if (!ok) throw new Error(message); }
function command(name: string) {
  // Native bridge uses plugin invoke arguments; unwrap the encoded payload.
  return commands.flatMap((args) => {
    const text = JSON.stringify(args);
    if (!text.includes(name)) return [];
    const raw = (args.cmd ?? args.payload ?? args.command ?? args) as Record<string, unknown> | string;
    if (typeof raw === 'string') { try { return [JSON.parse(raw)]; } catch { return []; } }
    return [raw];
  }).at(-1);
}
async function emit(data: Record<string, unknown>) {
  await act(async () => listener({ t: 'page', event: 'quality', data } as SiteEvent));
}
async function reset() { await act(async () => root.render(null)); commands.length = published.length = 0; }
const noop = () => {};
const handlers = { canSend: true, onDraft: noop, onSend: noop, onRetry: noop, onCancelTransfer: noop,
  onOpenImage: noop, onEmoji: noop, onReact: noop, onToggleSaveHistory: noop };
const text = (id: string): ChatMessage => ({ id, from: 'guest', name: 'Guest', color: '#fff', ts: Date.now(), kind: 'text', text: id });

const regression = {
  async chat() {
    await reset();
    let messages = Array.from({ length: 100 }, (_, i) => text(`message-${i}`));
    const render = () => root.render(<div><style>{`.hw-chatmessages{height:180px;overflow:auto}.hw-msg{height:40px}`}</style>
      <ChatPanel {...handlers} messages={messages} images={{}} typingNames={[]}
        draft="" emojiOpen={false} recents={[]} saveHistory={false} notice={null} onToggleEmoji={noop} /></div>);
    await act(async () => render());
    const list = document.querySelector('.hw-chatmessages')! as HTMLDivElement;
    assert(list.scrollTop > 0, 'initial chat must follow bottom');
    list.scrollTop = 120;
    list.dispatchEvent(new Event('scroll', { bubbles: true }));
    messages = [...messages, text('incoming')];
    await act(async () => render());
    assert(list.scrollTop === 120, 'incoming message displaced history reader');
    messages = [...messages, { ...text('outgoing'), self: true }];
    await act(async () => render());
    assert(list.scrollTop > 120, 'own send must return to bottom');
    await reset();
    let renders = 0;
    useChatStore.getState().init('test');
    function RoomProbe() {
      renders++;
      return <><RoomChat connected {...handlers} /><RoomVoiceDock active muted={false} meterVisible relayRoom={false} level={level} speaking={{}} busy={false} canStart onToggleMic={noop} /></>;
    }
    await act(async () => root.render(<RoomProbe />));
    const before = renders;
    await act(async () => {
      for (let i = 0; i < 50; i++) {
        level.setState(i / 50, true);
        useChatStore.getState().setDraft(`draft-${i}`);
        useChatStore.getState().setTransfer({ id: 'photo', direction: 'out', progress: i, total: 50 });
      }
    });
    assert(renders === before, 'frequent chat updates rendered room parent');
    assert((document.querySelector('textarea') as HTMLTextAreaElement).value === 'draft-49', 'draft did not update');
    await reset();
    useChatStore.getState().reset();
    return { historyScroll: 'passed', ownSendScroll: 'passed', parentIsolation: 'passed' };
  },
  async quality() {
    await reset();
    await act(async () => root.render(<Probe />));
    await act(async () => controller.show());
    const sessionId = controller.state!.sessionId;
    await emit({ sessionId, status: 'ready', provider: 'hls', options, selected: 'auto' });
    await act(async () => controller.select('low'));
    const requestId = controller.state!.pending!.requestId;
    await act(async () => controller.dismiss());
    assert(!controller.open, 'dismiss should hide menu');
    await emit({ sessionId, status: 'ready', provider: 'hls', options, selected: 'low',
      result: { requestId, outcome: 'selected' } });
    assert(published.length === 1 && published[0] === 720, 'dismiss lost confirmed publication');
    await act(async () => root.render(<Probe preference={720} />));
    const automaticSession = command('probeQuality')?.sessionId;
    assert(automaticSession, 'shared preference must probe');
    const before = commands.length;
    await emit({ sessionId: automaticSession, status: 'ready', provider: 'hls', options, selected: 'low' });
    assert(!commands.slice(before).some((args) => JSON.stringify(args).includes('setQuality')), 'host bitrate was overwritten');
    await emit({ sessionId, status: 'ready', provider: 'hls', options, selected: 'low', result: { requestId, outcome: 'selected' } });
    assert(published.length === 1, 'old confirmation published twice');
    await reset();
    return { dismissBeforeAck: 'passed', preservedLowBitrate: 'passed', staleAck: 'passed' };
  },
  async reactions() {
    await reset();
    const dropped: string[] = [];
    const reaction = { key: 'expired', at: Date.now() - 60000, emoji: '🔥', from: 'self', name: 'Me', self: true, x: .5, y: .5 };
    await act(async () => root.render(<FloatingReactions reactions={[reaction]} onDone={(key) => dropped.push(key)} />));
    assert(!document.querySelector('.hw-floating'), 'old reaction reanimated');
    assert(dropped.includes('expired'), 'old reaction was retained');
    dropped.length = 0;
    const fresh = { ...reaction, key: 'fresh', at: Date.now() };
    await act(async () => root.render(<FloatingReactions reactions={[fresh]} onDone={(key) => dropped.push(key)} />));
    assert(document.querySelector('.hw-floating'), 'fresh reaction missing');
    const hidden = Object.getOwnPropertyDescriptor(document, 'hidden');
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    if (hidden) Object.defineProperty(document, 'hidden', hidden); else delete (document as any).hidden;
    assert(dropped.includes('fresh'), 'background did not clear reaction');
    await reset();
    return { expiredOnRemount: 'passed', freshReaction: 'passed', hiddenCleanup: 'passed' };
  },

};
Object.assign(window, { regression });
const output = document.createElement('pre');
document.body.prepend(output);
for (const [name, run] of Object.entries(regression)) {
  try {
    output.textContent += name + ' ' + JSON.stringify(await run()) + '\n';
  } catch (error) {
    output.textContent += name + ' FAILED ' + String(error) + '\n';
  }
}
