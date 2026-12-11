/*
 * Личные сообщения: список диалогов, открытый диалог и фото из файлового кэша.
 *
 * Важное отличие от чата комнаты: DM не смешиваются с `room_chat` ни в БД, ни
 * в этом store. Фото здесь живут blob-URL'ами из кэша (LRU 200 МБ, §4.7), а не
 * только в памяти сессии.
 */

import { create } from 'zustand';
import {
  listConversation,
  listLastMessages,
  setDmStatus,
  type DmMessage,
} from '../db/repo/dm';
import { mediaImageUrl } from '../db/repo/media';

export type DmStatus = 'idle' | 'loading' | 'ready';

export interface DmPeerSummary {
  peerUserId: string;
  lastMessage: DmMessage | null;
  unread: number;
}

export interface DmTransferState {
  id: string;
  direction: 'in' | 'out';
  progress: number;
  total: number;
}

export interface DmState {
  status: DmStatus;
  peers: DmPeerSummary[];
  activePeer: string | null;
  messages: DmMessage[];
  /** imageId/msgId → blob URL из кэша. */
  images: Record<string, string>;
  transfers: Record<string, DmTransferState>;
  draft: string;
  error: string | null;

  loadPeers: () => Promise<void>;
  openPeer: (peerUserId: string) => Promise<void>;
  reloadActive: () => Promise<void>;
  closePeer: () => void;
  setDraft: (draft: string) => void;
  markDelivered: (msgId: string) => Promise<void>;
  setImageUrl: (id: string, url: string) => void;
  resolveImages: () => Promise<void>;
  setTransfer: (transfer: DmTransferState) => void;
  clearTransfer: (id: string) => void;
}

let conversationRequest = 0;
let imageRequest = 0;
function releaseImages(images: Record<string, string>): void {
  for (const url of new Set(Object.values(images))) URL.revokeObjectURL(url);
}

export const useDmStore = create<DmState>((set, get) => ({
  status: 'idle',
  peers: [],
  activePeer: null,
  messages: [],
  images: {},
  transfers: {},
  draft: '',
  error: null,

  loadPeers: async () => {
    if (get().status === 'loading') {
      return;
    }
    set({ status: 'loading', error: null });
    try {
      const last = await listLastMessages();
      const peers: DmPeerSummary[] = [...last.entries()].map(([peerUserId, message]) => ({
        peerUserId,
        lastMessage: message,
        unread: 0,
      }));
      peers.sort((left, right) => (right.lastMessage?.ts ?? 0) - (left.lastMessage?.ts ?? 0));
      set({ peers, status: 'ready' });
    } catch (error) {
      set({
        status: 'ready',
        error: error instanceof Error ? error.message : 'Не удалось прочитать диалоги',
      });
    }
  },

  openPeer: async (peerUserId) => {
    ++conversationRequest;
    ++imageRequest;
    releaseImages(get().images);
    set({ activePeer: peerUserId, messages: [], images: {}, transfers: {}, draft: '' });
    await get().reloadActive();
  },

  reloadActive: async () => {
    const peer = get().activePeer;
    if (!peer) {
      return;
    }
    const request = ++conversationRequest;
    const current = () => request === conversationRequest && get().activePeer === peer;
    const messages = await listConversation(peer);
    if (!current()) return;
    set({ messages });
    await get().resolveImages();
    const last = await listLastMessages();
    if (!current()) return;
    set((state) => ({
      peers: state.peers.map((item) =>
        item.peerUserId === peer
          ? { ...item, lastMessage: last.get(peer) ?? item.lastMessage }
          : item,
      ),
    }));
  },

  closePeer: () => {
    ++conversationRequest;
    ++imageRequest;
    releaseImages(get().images);
    set({ activePeer: null, messages: [], images: {}, transfers: {}, draft: '' });
  },

  setDraft: (draft) => set({ draft: draft.slice(0, 4000) }),

  markDelivered: async (msgId) => {
    await setDmStatus(msgId, 'delivered');
    set((state) => ({
      messages: state.messages.map((message) =>
        message.id === msgId ? { ...message, status: 'delivered' } : message,
      ),
    }));
  },

  setImageUrl: (id, url) => {
    const old = get().images[id];
    if (old && old !== url) URL.revokeObjectURL(old);
    set((state) => ({ images: { ...state.images, [id]: url } }));
  },

  /** Подтянуть из кэша все фото открытого диалога, которых нет в памяти. */
  resolveImages: async () => {
    const messages = get().messages;
    const peer = get().activePeer;
    const request = ++imageRequest;
    const current = () => imageRequest === request && get().activePeer === peer && get().messages === messages;
    const paths = new Set(messages.filter((m) => m.kind === 'image' && m.imagePath).map((m) => m.imagePath!));
    const next: Record<string, string> = {};
    for (const [path, url] of Object.entries(get().images)) {
      if (paths.has(path)) next[path] = url;
      else URL.revokeObjectURL(url);
    }
    set({ images: next });
    for (const message of messages) {
      if (message.kind !== 'image' || !message.imagePath) {
        continue;
      }
      const key = message.imagePath;
      if (next[key]) {
        continue;
      }
      const url = await mediaImageUrl(message.imagePath, { owned: true });
      if (!current()) {
        if (url) URL.revokeObjectURL(url);
        return;
      }
      if (url) {
        next[key] = url;
        set((state) => ({ images: { ...state.images, [key]: url } }));
      }
    }
  },

  setTransfer: (transfer) =>
    set((state) => ({ transfers: { ...state.transfers, [transfer.id]: transfer } })),

  clearTransfer: (id) =>
    set((state) => {
      if (!state.transfers[id]) {
        return state;
      }
      const next = { ...state.transfers };
      delete next[id];
      return { transfers: next };
    }),
}));
