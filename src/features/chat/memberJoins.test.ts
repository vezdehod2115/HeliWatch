import { describe, expect, it } from 'vitest';
import { createMemberJoinLog } from './memberJoins';
import type { MemberInfo } from '../../net/protocol';

const member: MemberInfo = { userId: 'anna', peerId: 'peer1', name: 'Анна', color: '#fff', joinedAt: 1000, host: false };
describe('room admission log', () => {
  it('records confirmed members once across roster, profile and transport updates', () => {
    const log = createMemberJoinLog('room');
    const [event] = log([member]);
    expect(event).toMatchObject({ ts: 1000, from: 'anna', system: true });
    expect(event!.text).toContain('Анна');
    expect(log([{ ...member, name: 'Новое имя', peerId: 'replacement' }])).toEqual([]);
    expect(log([])).toEqual([]);
    expect(log([member])).toEqual([]);
    expect(log([{ ...member, joinedAt: 2000 }])).toHaveLength(1);
  });
  it('uses visit timestamps and keeps separate rooms independent', () => {
    const log = createMemberJoinLog('room');
    const events = log([{ ...member, userId: 'bob', joinedAt: 2000 }, member]);
    expect(events.map((event) => event.ts)).toEqual([1000, 2000]);
    expect(createMemberJoinLog('other')([member])[0]!.id).not.toBe(events[0]!.id);
  });
});
