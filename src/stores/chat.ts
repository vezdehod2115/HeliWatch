/*
 * Состояние чата комнаты: сообщения, «печатает…», прогресс фото, реакции,
 * черновик и недавние эмодзи. Сеть и SQLite живут снаружи (RoomScreen,
 * db/repo/chat.ts), поэтому store остаётся простым и предсказуемым.
 */

import { create } from 'zustand';
import type { ChatMessage } from '../net/protocol';
import { RECENT_LIMIT, pushRecent } from '../features/chat/emoji';

export interface ChatTransfer {
  id: string;
  direction: 'out' | 'in';
  /** Сколько байт передано/получено. */
  progress: number;
  total: number;
  phase?: 'preparing' | 'sending';
  name?: string;
}

export interface FloatingReaction {
  key: string;
  emoji: string;
  from: string;
  name: string;
  /** Координаты нажатия в долях экрана (0…1). */
  x: number;
  y: number;
  at: number;
  self: boolean;
}

export interface TypingPeer {
  name: string;
  until: number;
}

const MAX_MESSAGES = 300;

export interface ChatState {
  roomCode: string;
  messages: ChatMessage[];
  /** Сигнал новой доставки, отдельно от истории и черновиков передачи фото. */
  latestIncoming: ChatMessage | null;
  /** imageId → object URL (фото живут в памяти сессии). */
  images: Record<string, string>;
  transfers: Record<string, ChatTransfer>;
  reactions: FloatingReaction[];
  typing: Record<string, TypingPeer>;
  emojiOpen: boolean;
  draft: string;
  recents: string[];
  saveHistory: boolean;
  notice: string | null;

  init: (roomCode: string, options?: { recents?: string[]; saveHistory?: boolean }) => void;
  reset: () => void;
  setEmojiOpen: (open: boolean) => void;
  setDraft: (draft: string) => void;
  setSaveHistory: (save: boolean) => void;
  setNotice: (notice: string | null) => void;
  addMessage: (message: ChatMessage) => void;
  updateMessage: (id: string, patch: Partial<ChatMessage>) => void;
  loadMessages: (messages: ChatMessage[]) => void;
  setImage: (id: string, url: string) => void;
  clearImage: (id: string) => void;
  setTransfer: (transfer: ChatTransfer) => void;
  clearTransfer: (id: string) => void;
  addReaction: (reaction: Omit<FloatingReaction, 'key' | 'at'>) => string;
  dropReaction: (key: string) => void;
  setTyping: (userId: string, name: string, on: boolean, now?: number) => void;
  pruneTyping: (now?: number) => void;
  rememberEmoji: (emoji: string) => void;
  setRecents: (recents: string[]) => void;
}

const initial = {
  roomCode: '',
  messages: [] as ChatMessage[],
  latestIncoming: null as ChatMessage | null,
  images: {} as Record<string, string>,
  transfers: {} as Record<string, ChatTransfer>,
  reactions: [] as FloatingReaction[],
  typing: {} as Record<string, TypingPeer>,
  emojiOpen: false,
  draft: '',
  recents: [] as string[],
  saveHistory: false,
  notice: null as string | null,
};

let reactionSeq = 0;
const imageViewers = new Map<string, { count: number }>();
const evictedImages = new Set<string>();
const evictedOutgoing = new Map<string, string>();

function isIncomingDelivered(message: ChatMessage): boolean {
  return !message.system && !message.self && !message.pending && !message.failed;
}

/** Оставляем вытесненный URL доступным по imageId до закрытия просмотрщика. */
export function retainChatImage(url: string): (() => void) | undefined {
  if (!Object.values(useChatStore.getState().images).includes(url)) return;
  const viewers = imageViewers.get(url) ?? { count: 0 };
  viewers.count += 1;
  imageViewers.set(url, viewers);
  let released = false;
  return () => {
    if (released || imageViewers.get(url) !== viewers) return;
    released = true;
    viewers.count -= 1;
    if (viewers.count > 0) return;
    imageViewers.delete(url);

    const state = useChatStore.getState();
    if (!Object.values(state.images).includes(url)) {
      URL.revokeObjectURL(url);
      return;
    }
    const ids = [...evictedImages].filter((id) => state.images[id] === url);
    const images = pruneEvictedImages(state, ids);
    if (images !== state.images) useChatStore.setState({ images });
  };
}

export const useChatStore = create<ChatState>((set, get) => ({
  ...initial,

  init: (roomCode, options = {}) => {
    revokeImages(get().images);
    set({
      ...initial,
      roomCode,
      recents: (options.recents ?? []).slice(0, RECENT_LIMIT),
      saveHistory: options.saveHistory ?? false,
    });
  },

  reset: () => {
    revokeImages(get().images);
    set({ ...initial });
  },

  setEmojiOpen: (open) => set({ emojiOpen: open }),

  setDraft: (draft) => set({ draft: draft.slice(0, 4000) }),

  setSaveHistory: (save) => set({ saveHistory: save }),

  setNotice: (notice) => set({ notice }),

  addMessage: (message) => {
    const state = get();
    const exists = state.messages.some((item) => item.id === message.id);
    if (exists) {
      return;
    }
    evictedOutgoing.delete(message.id);
    const next = [...state.messages, message];
    const messages = next.slice(-MAX_MESSAGES);
    const latestIncoming = isIncomingDelivered(message) ? message : state.latestIncoming;
    const images = evictPhotos({ ...state, messages }, next.slice(0, -MAX_MESSAGES));
    set({ messages, latestIncoming, images });
  },

  updateMessage: (id, patch) =>
    set((state) => {
      let latestIncoming = state.latestIncoming;
      const messages = state.messages.map((message) => {
        if (message.id !== id) return message;
        const updated = { ...message, ...patch };
        // На image-start ещё нет автора. Сигнал даём после успешной доставки.
        if (message.kind === 'image' && message.pending && isIncomingDelivered(updated)) {
          latestIncoming = updated;
        }
        return updated;
      });
      const imageId = evictedOutgoing.get(id);
      if (imageId && patch.pending === false) {
        evictedOutgoing.delete(id);
        if (!patch.failed) {
          evictedImages.add(imageId);
          return { messages, latestIncoming, images: pruneEvictedImages({ ...state, messages }, [imageId]) };
        }
      }
      return { messages, latestIncoming };
    }),

  // История из SQLite может прийти после живых сообщений. Не затираем их и
  // не считаем записи из истории новыми уведомлениями.
  loadMessages: (history) =>
    set((state) => {
      const liveIds = new Set(state.messages.map((message) => message.id));
      const stored = new Map(history.filter((message) => !liveIds.has(message.id))
        .map((message) => [message.id, message]));
      const next = [...stored.values(), ...state.messages];
      const messages = next.slice(-MAX_MESSAGES);
      for (const message of stored.values()) evictedOutgoing.delete(message.id);
      const images = evictPhotos({ ...state, messages }, next.slice(0, -MAX_MESSAGES));
      return { messages, images };
    }),

  setImage: (id, url) => set((state) => {
    const previous = state.images[id];
    if (previous === url) return state;
    const images = { ...state.images, [id]: url };
    evictedImages.delete(id);
    if (previous) revokeUnusedImage(previous, images);
    return { images };
  }),

  clearImage: (id) =>
    set((state) => {
      const url = state.images[id];
      if (!url) {
        return state;
      }
      const images = { ...state.images };
      delete images[id];
      evictedImages.delete(id);
      revokeUnusedImage(url, images);
      return { images };
    }),

  setTransfer: (transfer) =>
    set((state) => ({ transfers: { ...state.transfers, [transfer.id]: transfer } })),

  clearTransfer: (id) =>
    set((state) => {
      if (!state.transfers[id]) {
        return state;
      }
      const transfers = { ...state.transfers };
      delete transfers[id];
      return { transfers, images: pruneEvictedImages({ ...state, transfers }, [id]) };
    }),

  addReaction: (reaction) => {
    reactionSeq += 1;
    const key = `r${reactionSeq}`;
    const now = Date.now();
    const entry: FloatingReaction = { ...reaction, key, at: now };
    set((state) => ({
      // Больше дюжины одновременных реакций — уже шум; старые вытесняем.
      reactions: [...state.reactions.filter((item) => now - item.at < 6000), entry].slice(-12),
    }));
    return key;
  },

  dropReaction: (key) =>
    set((state) => ({ reactions: state.reactions.filter((item) => item.key !== key) })),

  setTyping: (userId, name, on, now = Date.now()) =>
    set((state) => {
      const typing = { ...state.typing };
      if (on) {
        typing[userId] = { name, until: now + 4000 };
      } else {
        delete typing[userId];
      }
      return { typing };
    }),

  pruneTyping: (now = Date.now()) =>
    set((state) => {
      const entries = Object.entries(state.typing).filter(([, peer]) => peer.until > now);
      if (entries.length === Object.keys(state.typing).length) {
        return state;
      }
      return { typing: Object.fromEntries(entries) };
    }),

  rememberEmoji: (emoji) =>
    set((state) => ({ recents: pushRecent(state.recents, emoji, RECENT_LIMIT) })),

  setRecents: (recents) => set({ recents: sanitize(recents) }),
}));

function sanitize(values: string[]): string[] {  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) {
      continue;
    }
    seen.add(value);
    result.push(value);
    if (result.length >= RECENT_LIMIT) {
      break;
    }
  }
  return result;
}

type ImageState = Pick<ChatState, 'images' | 'messages' | 'transfers'>;

function evictPhotos(state: ImageState, evicted: ChatMessage[]): ChatState['images'] {
  const ids = new Set<string>();
  for (const { kind, id, imageId, pending, failed } of evicted) {
    if (kind !== 'image' || !imageId || failed) continue;
    if (pending) {
      // Входящее фото при завершении снова добавится в чат; исходящее только обновится.
      if (state.transfers[imageId]?.direction === 'out') evictedOutgoing.set(id, imageId);
    } else {
      ids.add(imageId);
      evictedImages.add(imageId);
    }
  }
  return pruneEvictedImages(state, ids);
}

function pruneEvictedImages(state: ImageState, ids: Iterable<string>): ChatState['images'] {
  let images = state.images;
  for (const id of ids) {
    if (!evictedImages.has(id)) continue;
    const url = images[id];
    if (!url || state.messages.some((message) => message.imageId === id)) {
      evictedImages.delete(id);
      continue;
    }
    if (state.transfers[id] || imageViewers.has(url)) continue;
    evictedImages.delete(id);
    if (images === state.images) images = { ...images };
    delete images[id];
    revokeUnusedImage(url, images);
  }
  return images;
}

function revokeUnusedImage(url: string, images: ChatState['images']): void {
  if (!imageViewers.has(url) && !Object.values(images).includes(url)) URL.revokeObjectURL(url);
}

function revokeImages(images: Record<string, string>): void {
  for (const url of new Set([...Object.values(images), ...imageViewers.keys()])) {
    if (url) URL.revokeObjectURL(url);
  }
  imageViewers.clear();
  evictedImages.clear();
  evictedOutgoing.clear();
}
