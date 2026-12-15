import type { BlobTransport } from './blobs';
import { createEnvelope } from './protocol';
import type { Channel } from './transport';

/** One transfer owns a captured channel and admission generation for each recipient. */
export function admittedBlobTransport(options: {
  channel: Channel | null;
  currentChannel: () => Channel | null;
  recipients: string[];
  admitted: (id: string) => boolean;
  selfUserId: string;
  roomId: string;
  now: () => number;
}): BlobTransport {
  const { channel, recipients } = options;
  const check = (id: string) => {
    if (!channel || options.currentChannel() !== channel || !recipients.includes(id) || !options.admitted(id)) {
      throw new Error('Получатель отключился');
    }
  };
  const send = async (to: string | undefined, action: (id: string) => void | Promise<void>) => {
    for (const id of to ? [to] : recipients) {
      check(id);
      await action(id);
      check(id);
    }
  };
  return {
    sendJson: (type, data, to) => send(to, (id) => {
      const envelope = createEnvelope(type, data, options.selfUserId, options.roomId, { to: id, now: options.now() });
      return channel!.sendConfirmed ? channel!.sendConfirmed(envelope, id) : channel!.send(envelope, id);
    }),
    sendBlob: (frame, to) => send(to, (id) => channel!.sendBlobConfirmed
      ? channel!.sendBlobConfirmed(frame, id) : channel!.sendBlob(frame, id)),
  };
}
