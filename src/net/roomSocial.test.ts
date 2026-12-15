import { describe, expect, it, vi } from 'vitest';
import { RoomSocial } from './roomSocial';
import { createIdentity, signEnvelope } from './identity';
import { createEnvelope } from './protocol';

describe('social admission lease', () => {
  it('does not emit a signed event after its peer session expires during verification', async () => {
    const identity = await createIdentity();
    const envelope = createEnvelope('friend-request', { name: 'Анна', color: '#ffffff' }, identity.userId, 'room');
    envelope.sig = await signEnvelope(envelope, identity.privateJwk);
    const emit = vi.fn();
    const social = new RoomSocial(emit, 'self');
    let active = true;
    const pending = social.receive(envelope, { pub: identity.publicJwk, userId: identity.userId,
      current: () => active, allow: () => true });
    active = false;
    await pending;
    expect(emit).not.toHaveBeenCalled();
    await social.receive(envelope, { pub: identity.publicJwk, userId: identity.userId,
      current: () => true, allow: () => true });
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'friend-request', from: identity.userId }));
  });
});
