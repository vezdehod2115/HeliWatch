import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { saveRoomMessage } from '../../db/repo/chat';
import { SETTINGS_KEYS, writeSetting } from '../../db/repo/settings';
import type { ChatMessage } from '../../net/protocol';
import { RELAY_IMAGE_MAX_BYTES } from '../../net/relayImages';
import type { RoomClient } from '../../net/room';
import { useChatStore } from '../../stores/chat';
import { useSettingsStore } from '../../stores/settings';
import type { PreparedImage } from './imagePrep';
import { startChatPhoto } from './outgoingPhoto';

const TYPING_IDLE_MS = 2500;
export const DEFAULT_REACTION_X = 0.5;
export const DEFAULT_REACTION_Y = 0.62;

export function useRoomChatActions({ code, clientRef, relayRoom, userId, displayName, nameColor, notify }: {
  code: string;
  clientRef: RefObject<RoomClient | null>;
  relayRoom: boolean;
  userId: string;
  displayName: string;
  nameColor: string;
  notify: (message: string) => void;
}) {
  const preparedRef = useRef(new Map<string, PreparedImage>());
  const preparingPhotos = useRef(new Map<string, () => void>());
  const photoSources = useRef(new Map<string, File>());
  const typingTimer = useRef<number | null>(null);
  const cleanupPhotos = useCallback(() => {
    for (const prepared of preparedRef.current.values()) URL.revokeObjectURL(prepared.previewUrl);
    preparedRef.current.clear();
    for (const cancel of preparingPhotos.current.values()) cancel();
    preparingPhotos.current.clear();
    photoSources.current.clear();
  }, []);

  useEffect(() => () => {
    if (typingTimer.current !== null) window.clearTimeout(typingTimer.current);
  }, []);

  const persistMessage = useCallback((message: ChatMessage) => {
    if (!useChatStore.getState().saveHistory || message.kind !== 'text' || !message.text) {
      return;
    }
    void saveRoomMessage(code, message).catch(() => undefined);
  }, [code]);

  const sendChat = useCallback(() => {
    const client = clientRef.current;
    const store = useChatStore.getState();
    if (!store.draft.trim()) return;
    if (!client || client.phase !== 'joined') {
      notify('Дождитесь подключения к комнате — черновик сохранён');
      return;
    }
    const message = client.sendChat(store.draft);
    if (!message) {
      notify('Слишком быстро — попробуйте ещё раз');
      return;
    }
    store.addMessage(message);
    store.setDraft('');
    persistMessage(message);
    client.sendTyping(false);
    if (typingTimer.current !== null) {
      window.clearTimeout(typingTimer.current);
      typingTimer.current = null;
    }
  }, [persistMessage, notify]);

  const onDraft = useCallback((text: string) => {
    const store = useChatStore.getState();
    store.setDraft(text);
    const client = clientRef.current;
    if (!client) {
      return;
    }
    const typing = text.trim().length > 0;
    client.sendTyping(typing);
    if (typingTimer.current !== null) {
      window.clearTimeout(typingTimer.current);
    }
    typingTimer.current = null;
    if (!typing) return;
    typingTimer.current = window.setTimeout(() => {
      typingTimer.current = null;
      clientRef.current?.sendTyping(false);
    }, TYPING_IDLE_MS);
  }, []);

  const rememberEmoji = useCallback((emoji: string) => {
    const store = useChatStore.getState();
    store.rememberEmoji(emoji);
    void writeSetting(SETTINGS_KEYS.emojiRecent, store.recents).catch(() => undefined);
  }, []);

  const onEmoji = useCallback(
    (emoji: string) => {
      const store = useChatStore.getState();
      store.setDraft(`${store.draft}${emoji}`);
      store.setEmojiOpen(false);
      rememberEmoji(emoji);
    },
    [rememberEmoji],
  );

  const sendReaction = useCallback(
    (emoji: string) => {
      const client = clientRef.current;
      if (!client) {
        return;
      }
      const position = {
        x: DEFAULT_REACTION_X + (Math.random() - 0.5) * 0.32,
        y: DEFAULT_REACTION_Y + (Math.random() - 0.5) * 0.06,
      };
      const sent = client.sendReaction(emoji, position);
      if (!sent) {
        return;
      }
      useChatStore.getState().addReaction({
        emoji,
        from: userId,
        name: displayName,
        x: sent.x ?? position.x,
        y: sent.y ?? position.y,
        self: true,
      });
      rememberEmoji(emoji);
    },
    [userId, displayName, rememberEmoji],
  );

  /** Отправка фото: прогресс, отмена и повтор живут в ChatPanel. */
  const sendPreparedImage = useCallback((prepared: PreparedImage, reservedId?: string) => {
    const client = clientRef.current;
    const store = useChatStore.getState();
    if (!client) {
      return;
    }
    let imageId = '';
    const handle = client.sendImage(
      { bytes: prepared.bytes, mime: prepared.mime, w: prepared.w, h: prepared.h },
      {
        id: reservedId,
        onProgress: (sent, total) => {
          if (!imageId) {
            return;
          }
          useChatStore.getState().setTransfer({
            id: imageId,
            direction: 'out',
            progress: sent,
            total,
          });
        },
      },
    );
    imageId = handle.id;
    preparedRef.current.set(imageId, prepared);
    store.setImage(imageId, prepared.previewUrl);
    store.addMessage({
      id: imageId,
      from: userId,
      name: displayName,
      color: nameColor,
      ts: Date.now(),
      kind: 'image',
      imageId,
      self: true,
      pending: true,
    });
    store.updateMessage(imageId, { pending: true, failed: false, text: undefined });
    store.setTransfer({
      id: imageId,
      direction: 'out',
      progress: 0,
      total: prepared.bytes.byteLength,
      phase: 'sending',
    });
    void handle.done.then((result) => {
      if (clientRef.current !== client) return;
      const state = useChatStore.getState();
      state.clearTransfer(imageId);
      if (result.ok) {
        state.updateMessage(imageId, { pending: false });
        preparedRef.current.delete(imageId);
        return;
      }
      state.updateMessage(imageId, {
        pending: false,
        failed: true,
        text: result.cancelled ? 'Отменено' : undefined,
      });
      if (!result.cancelled) {
        notify(result.error ?? 'Фото не доставлено');
      }
    });
  }, [userId, displayName, nameColor, notify]);

  const onPhoto = useCallback(
    (file: File, reservedId?: string) => {
      const client = clientRef.current;
      if (!client) return;
      const outgoing = Object.values(useChatStore.getState().transfers).filter((item) => item.direction === 'out');
      if (outgoing.length >= 4) {
        notify('Дождитесь отправки или отмените одно из четырёх фото');
        return;
      }
      try {
        const preparation = startChatPhoto({ file, id: reservedId,
          author: { userId: userId, name: displayName, color: nameColor },
          maxBytes: relayRoom ? RELAY_IMAGE_MAX_BYTES : undefined,
          isCurrent: () => clientRef.current === client,
          send: (prepared, id) => {
            photoSources.current.delete(id);
            sendPreparedImage(prepared, id);
          }, notify: (message) => notify(message),
        });
        photoSources.current.set(preparation.id, file);
        preparingPhotos.current.set(preparation.id, preparation.cancel);
        void preparation.done.finally(() => {
          if (preparingPhotos.current.get(preparation.id) === preparation.cancel) preparingPhotos.current.delete(preparation.id);
        });
      } catch (error) {
        notify(error instanceof Error ? error.message : 'Не удалось подготовить фото');
      }
    },
    [relayRoom, sendPreparedImage, userId, displayName, nameColor, notify],
  );

  const onRetryImage = useCallback(
    (messageId: string) => {
      const prepared = preparedRef.current.get(messageId);
      if (prepared) {
        sendPreparedImage(prepared, messageId);
        return;
      }
      const source = photoSources.current.get(messageId);
      if (source) {
        onPhoto(source, messageId);
        return;
      }
      notify('Выберите фото заново');
    },
    [sendPreparedImage, onPhoto, notify],
  );

  const onCancelTransfer = useCallback((imageId: string) => {
    preparingPhotos.current.get(imageId)?.();
    clientRef.current?.cancelImage(imageId);
  }, []);

  const toggleSaveHistory = useCallback(() => {
    const store = useChatStore.getState();
    const next = !store.saveHistory;
    store.setSaveHistory(next);
    void useSettingsStore.getState().update('chatHistory', next);
    if (next) {
      for (const message of store.messages) {
        if (message.kind === 'text' && message.text) {
          void saveRoomMessage(code, message).catch(() => undefined);
        }
      }
      notify('История чата сохраняется на этом телефоне');
    } else {
      notify('История чата больше не сохраняется');
    }
  }, [code, notify]);

  return { onDraft, sendChat, onPhoto, onRetryImage, onCancelTransfer, onEmoji, sendReaction, toggleSaveHistory, cleanupPhotos };
}
