import { useMemo } from 'react';
import type { Friend } from '../../db/repo/friends';
import type { LocalProfile } from '../../db/repo/identity';
import type { ChatMessage, MemberInfo } from '../../net/protocol';
import { useFriendsStore } from '../../stores/friends';
import { useProfileStore } from '../../stores/profile';
import { useRoomStore } from '../../stores/room';

type Author = Pick<ChatMessage, 'from' | 'name' | 'color' | 'self'>;
type Profile = Pick<LocalProfile, 'userId' | 'avatarHash' | 'displayName' | 'nameColor'>;
type Contact = Pick<Friend, 'userId' | 'avatarHash' | 'displayName' | 'nameColor'>;
type Member = Pick<MemberInfo, 'userId' | 'avatarHash' | 'name' | 'color'>;

function contactAvatar(contact: Contact) {
  return { hash: contact.avatarHash, name: contact.displayName, color: contact.nameColor };
}

/** Текущий профиль в комнате важнее старой карточки друга (даже если фото удалено). */
export function makeRoomChatAvatarResolver(
  profile: Profile | null,
  members: readonly Member[],
  friends: readonly Contact[],
) {
  const byId = new Map(friends.map((friend) => [friend.userId, contactAvatar(friend)]));
  for (const member of members) {
    byId.set(member.userId, { hash: member.avatarHash ?? null, name: member.name, color: member.color });
  }
  const ownAvatar = profile && contactAvatar(profile);
  if (profile && ownAvatar) {
    byId.set(profile.userId, ownAvatar);
  }
  return ({ from, name, color, self }: Author) =>
    (self && ownAvatar) || byId.get(from) || { hash: null, name, color };
}

/** Один снимок профилей на чат, а не несколько подписок на каждое сообщение. */
export function useRoomChatAvatarResolver() {
  const profile = useProfileStore((state) => state.profile);
  const members = useRoomStore((state) => state.members);
  const friends = useFriendsStore((state) => state.friends);
  return useMemo(() => makeRoomChatAvatarResolver(profile, members, friends), [profile, members, friends]);
}
