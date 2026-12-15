import { verifyEnvelope, verifyEnvelopeWithUserId } from './identity';
import { isDmAckPayload, isDmMessagePayload, isDmOutboxOfferPayload,
  isFriendCard, isFriendRequestPayload, type Envelope } from './protocol';
import type { RoomEvent } from './room';

/** Admission is borrowed for one operation and rechecked after every crypto await. */
export class RoomSocial {
  constructor(private readonly emit: (event: RoomEvent) => void, private readonly selfUserId: string) {}

  async receive(envelope: Envelope, session: {
    pub?: JsonWebKey; userId?: string; current: () => boolean; allow: () => boolean;
  }): Promise<void> {
    if (!session.current() || !session.allow()) return;
    const data = envelope.d;
    if (envelope.t === 'dm-ack') {
      if (isDmAckPayload(data)) this.emit({ type: 'dm-ack', from: envelope.from, msgId: data.msgId });
      return;
    }
    if (envelope.t === 'dm-outbox-offer') {
      if (!session.userId || !isDmOutboxOfferPayload(data)) return;
      const messages: Envelope[] = [];
      for (const message of data.messages) {
        if (message.from !== session.userId || message.to !== this.selfUserId) continue;
        const verified = await verifyEnvelopeWithUserId(message, message.from);
        if (!session.current()) return;
        if (verified) messages.push(message);
      }
      if (messages.length) this.emit({ type: 'dm-outbox', from: session.userId, messages });
      return;
    }
    if (!session.pub) return;
    if (envelope.t === 'friend-request' && !isFriendRequestPayload(data)) return;
    if (envelope.t === 'friend-accept' && !isFriendCard(data)) return;
    if (envelope.t === 'dm-message' && !isDmMessagePayload(data)) return;
    if (!['friend-request', 'friend-accept', 'friend-remove', 'dm-message'].includes(envelope.t)) return;
    const verified = await verifyEnvelope(envelope, session.pub);
    if (!verified || !session.current()) return;
    if (envelope.t === 'friend-request' && isFriendRequestPayload(data)) {
      this.emit({ type: 'friend-request', from: envelope.from,
        card: { name: data.name, color: data.color, avatarHash: data.avatarHash }, note: data.note });
    } else if (envelope.t === 'friend-accept' && isFriendCard(data)) {
      this.emit({ type: 'friend-accepted', from: envelope.from,
        card: { name: data.name, color: data.color, avatarHash: data.avatarHash } });
    } else if (envelope.t === 'friend-remove') {
      this.emit({ type: 'friend-removed', from: envelope.from });
    } else if (envelope.t === 'dm-message' && isDmMessagePayload(data)) {
      this.emit({ type: 'dm', from: envelope.from, payload: data, envelope });
    }
  }
}
