/*
 * Транспортный канал комнаты. Интерфейс отделён от trystero, чтобы RoomClient
 * можно было тестировать с фейковым каналом в Node (см. room.test.ts).
 *
 * Голос и фото живут здесь же: `hw` — JSON-сообщения, `hw-blob` — бинарные
 * чанки (§4.1), а микрофон идёт MediaStream-треками через transceiver'ы.
 */

export interface Channel {
  readonly selfId: string;
  readonly strategy: string;
  onPeerJoin: ((peerId: string) => void) | null;
  onPeerLeave: ((peerId: string) => void) | null;
  onMessage: ((data: unknown, peerId: string) => void) | null;
  /** Бинарный action `hw-blob`: кадр чанка фото (см. net/blobs.ts). */
  onBlobMessage: ((data: unknown, peerId: string) => void) | null;
  /** Входящий голосовой поток пира (trystero onPeerStream). */
  onPeerStream:
    | ((stream: MediaStream, peerId: string, metadata?: unknown) => void)
    | null;
  send: (data: unknown, to?: string) => void;
  sendBlob: (data: ArrayBuffer, to?: string) => void;
  /** Завершение локальной отправки; подтверждение адресата этим не обещается. */
  sendConfirmed?: (data: unknown, to: string) => Promise<void>;
  sendBlobConfirmed?: (data: ArrayBuffer, to: string) => Promise<void>;
  /** Реле: адресная очередь фото с отдельным лимитом; false, если не поставлено в очередь. */
  sendBulk?: (data: unknown, peerId: string, isPending: () => boolean) => boolean;
  /** Реле: разрешение на фото и зашифрованный голос только для допущенного пира. */
  setRelayMediaPeer?: (peerId: string, allowed: boolean) => void;
  onPeerVoiceEnd?: ((peerId: string) => void) | null;
  knownPeers: () => string[];
  /** Число открытых сокетов (не гарантия подписки или обнаружения пиров). */
  relayCount: () => number;
  /** Микрофон добавляется адресно, только после авторизации пира в комнате. */
  addVoiceStream?: (stream: MediaStream, peerId: string) => void;
  /** Отозвать микрофон у конкретного пира или убрать закончившийся захват. */
  removeVoiceStream?: (peerId: string) => void;
  /**
   * Микрофон вкл/выкл через `sender.replaceTrack(track | null)` —
   * без renegotiation и без повторного `getUserMedia`.
   */
  setMicMuted?: (track: MediaStreamTrack, muted: boolean) => void;
  /**
   * Стрим файла хоста (этап 5): видео+звук одним MediaStream с метаданными
   * `{kind:'screen'}`. Отправляется только конкретному авторизованному зрителю.
   */
  addScreenStream?: (stream: MediaStream, peerId: string) => void;
  /** Остановить раздачу для зрителя (без peerId — для всей комнаты). */
  removeScreenStream?: (stream: MediaStream, peerId?: string) => void;
  leave: () => void;
}
