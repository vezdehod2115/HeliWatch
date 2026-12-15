import { describe, expect, it, vi } from 'vitest';
import { admittedBlobTransport } from './admittedBlobTransport';
import type { Channel } from './transport';

describe('admitted media transport', () => {
  it.each(['admission', 'channel'])('rejects %s changes while an asynchronous send completes', async (change) => {
    let finish!: () => void;
    const channel = { sendBlobConfirmed: vi.fn(() => new Promise<void>((done) => { finish = done; })) } as unknown as Channel;
    let current = channel;
    let admitted = true;
    const transport = admittedBlobTransport({ channel, currentChannel: () => current, recipients: ['peer'],
      admitted: () => admitted, selfUserId: 'self', roomId: 'room', now: () => 1 });
    const pending = transport.sendBlob(new ArrayBuffer(1), 'peer');
    if (change === 'admission') admitted = false;
    else current = {} as Channel;
    finish();
    await expect(pending).rejects.toThrow('отключился');
    await expect(transport.sendBlob(new ArrayBuffer(1), 'peer')).rejects.toThrow('отключился');
    expect(channel.sendBlobConfirmed).toHaveBeenCalledTimes(1);
  });
  it('cannot target an uncaptured recipient', async () => {
    const channel = { sendBlob: vi.fn() } as unknown as Channel;
    const transport = admittedBlobTransport({ channel, currentChannel: () => channel, recipients: ['allowed'],
      admitted: () => true, selfUserId: 'self', roomId: 'room', now: () => 1 });
    await expect(transport.sendBlob(new ArrayBuffer(1), 'waiting')).rejects.toThrow();
    expect(channel.sendBlob).not.toHaveBeenCalled();
  });
});
