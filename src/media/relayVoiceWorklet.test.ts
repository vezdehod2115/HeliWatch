import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import source from './relayVoiceWorklet.js?raw';
import { encodeRelayVoiceBlock } from './relayVoice';

function worklet(rate = 8000) {
  const sent: Array<{ bytes: ArrayBuffer; generation: number }> = [];
  let Ctor: any;
  const scope = { sampleRate: rate, currentTime: 0, Int16Array, Uint8Array, DataView,
    AudioWorkletProcessor: class { port = { onmessage: null, postMessage: (data: any) => sent.push(data) }; },
    registerProcessor: (_: string, type: any) => { Ctor = type; } };
  runInNewContext(source, scope);
  const node = new Ctor();
  const feed = (value: number, count: number) => {
    const input = new Float32Array(count).fill(value);
    node.process([[input]]);
    scope.currentTime += count / rate;
  };
  return { node, feed, sent };
}

describe('relay voice worklet', () => {
  it.each([8000, 44100, 48000])('uses the existing wire codec at %s Hz', (rate) => {
    const { feed, sent } = worklet(rate);
    feed(.25, Math.ceil(2561 * rate / 8000));
    expect(sent).toHaveLength(1);
    expect(new Uint8Array(sent[0]!.bytes)).toEqual(encodeRelayVoiceBlock(new Int16Array(2561).fill(8192)));
  });
  it('bounds unacknowledged audio and discards partial audio across reset', () => {
    const { feed, sent, node } = worklet();
    feed(.25, 2561 * 5);
    expect(sent).toHaveLength(1);
    node.port.onmessage({ data: { ack: true, reset: 7 } });
    feed(.5, 2560);
    expect(sent).toHaveLength(1);
    feed(.5, 1);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.generation).toBe(7);
    expect(new Uint8Array(sent[1]!.bytes)).toEqual(encodeRelayVoiceBlock(new Int16Array(2561).fill(16384)));
  });
});
