import type { ChatMessage, MemberInfo } from '../../net/protocol';

/** Admission timestamps identify a visit independently of transport reconnections. */
export function createMemberJoinLog(roomCode: string) {
  const seen = new Set<string>();
  return (members: MemberInfo[]): ChatMessage[] => {
    const events: ChatMessage[] = [];
    for (const member of [...members].sort((a, b) => a.joinedAt - b.joinedAt)) {
      if (!Number.isFinite(new Date(member.joinedAt).getTime()) || member.joinedAt <= 0) continue;
      const id = `room-join:${roomCode}:${member.userId}:${member.joinedAt}`;
      if (seen.has(id)) continue;
      seen.add(id);
      events.push({ id, from: member.userId, name: member.name, color: member.color,
        ts: member.joinedAt, kind: 'text', system: true,
        text: `К комнате присоединился участник ${member.name}` });
    }
    return events;
  };
}
