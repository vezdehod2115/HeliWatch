import { describe, expect, it } from 'vitest';
import { makeRoomChatAvatarResolver } from './roomChatAvatars';

const profile = { userId: 'self', displayName: 'Анна Орлова', nameColor: '#6ff0c4', avatarHash: 'own' };
const friend = { userId: 'friend', displayName: 'Саша', nameColor: '#af99ff', avatarHash: 'saved' };
const author = { name: 'Саша', color: '#9dbfb7' };

function member(avatarHash?: string) {
  return { userId: 'friend', name: 'Александр', color: '#ff8494', avatarHash };
}

describe('аватары авторов чата комнаты', () => {
  it('показывает локальный профиль и актуальный аватар участника по userId', () => {
    const avatarFor = makeRoomChatAvatarResolver(profile, [member('current')], [friend]);
    expect(avatarFor({ from: 'self', ...author })).toEqual({ hash: 'own', name: profile.displayName, color: profile.nameColor });
    expect(avatarFor({ from: 'friend', ...author })).toEqual({ hash: 'current', name: 'Александр', color: '#ff8494' });
    expect(avatarFor({ from: 'different-user-with-same-name', ...author })).toEqual({ hash: null, ...author });
  });

  it('использует карточку друга в истории и не подставляет старое фото, если участник удалил аватар', () => {
    expect(makeRoomChatAvatarResolver(null, [], [friend])({ from: 'friend', ...author }).hash).toBe('saved');
    expect(makeRoomChatAvatarResolver(null, [member()], [friend])({ from: 'friend', ...author }).hash).toBeNull();
  });

  it('для временной записи о входящем фото остаётся заглушка', () => {
    expect(makeRoomChatAvatarResolver(profile, [], [friend])({ from: '', name: 'Друг', color: '#9dbfb7' }))
      .toEqual({ hash: null, name: 'Друг', color: '#9dbfb7' });
  });
});
