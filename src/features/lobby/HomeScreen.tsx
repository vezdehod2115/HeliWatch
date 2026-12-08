import { useEffect, useRef, useState, type FormEvent } from 'react';
import { BrandMark, Icon } from '../../app/icons';
import {
  listRecentRooms,
  type RecentRoom,
} from '../../db/repo/rooms';
import type { LocalProfile } from '../../db/repo/identity';
import type { Identity } from '../../net/identity';
import { NAME_MAX, NAME_MIN } from '../../db/repo/profile';
import { normalizePassword, parseRoomInput, type RoomMode } from '../../net/protocol';
import { canUseAppUpdates } from '../../native/appUpdate';
import { useAppUpdateStore } from '../../stores/appUpdate';
import { LobbyList } from './LobbyList';
import { DEFAULT_ROOM_CREATION_OPTIONS, resolveRoomCreationOptions } from './roomCreation';
import type { RoomSetup } from './types';
import { useLobby } from './useLobby';

interface HomeScreenProps {
  identity: Identity;
  profile: LocalProfile;
  persisted: boolean;
  initialCode: { code: string; at: number } | null;
  onCreate: (setup: RoomSetup) => void;
  onJoin: (code: string, password: string | null) => void;
  onOpenRecent: (code: string, mode: RoomMode) => void;
  onRename: (name: string) => Promise<boolean>;
  onCodeConsumed?: () => void;
  notify: (text: string) => void;
  /** Разделы этапа 7: друзья, личка, статистика, настройки, профиль. */
  onOpenFriends: () => void;
  onOpenDm: () => void;
  onOpenStats: () => void;
  onOpenSettings: () => void;
  onOpenProfile: () => void;
  friendsCount: number;
  pendingFriends: number;
  unreadDm: number;
}

function relativeTime(timestamp: number): string {
  const minutes = Math.max(0, Math.round((Date.now() - timestamp) / 60000));
  if (minutes < 1) {
    return 'только что';
  }
  if (minutes < 60) {
    return `${minutes} мин назад`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return `${hours} ч назад`;
  }
  return `${Math.round(hours / 24)} дн назад`;
}

/** Главный экран: лобби, создание комнаты, вход по коду и недавние комнаты. */
export function HomeScreen({
  identity,
  profile,
  persisted,
  initialCode,
  onCreate,
  onJoin,
  onOpenRecent,
  onRename,
  onCodeConsumed,
  notify,
  onOpenFriends,
  onOpenDm,
  onOpenStats,
  onOpenSettings,
  onOpenProfile,
  friendsCount,
  pendingFriends,
  unreadDm,
}: HomeScreenProps) {
  const lobby = useLobby();
  const [name, setName] = useState(profile.displayName);
  const [nameBusy, setNameBusy] = useState(false);
  const [joinValue, setJoinValue] = useState('');
  const [joinPassword, setJoinPassword] = useState('');
  const [joinError, setJoinError] = useState<string | null>(null);
  const [creation, setCreation] = useState(DEFAULT_ROOM_CREATION_OPTIONS);
  const roomOptions = resolveRoomCreationOptions(creation);
  const { mode, relay, closed, limit } = roomOptions;
  const stream = mode === 'stream';
  const [title, setTitle] = useState('');
  const [knock, setKnock] = useState(false);
  const [password, setPassword] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [recent, setRecent] = useState<RecentRoom[]>([]);
  const joinRef = useRef<HTMLInputElement>(null);
  const update = useAppUpdateStore((state) => state.result);
  const checkUpdate = useAppUpdateStore((state) => state.check);

  useEffect(() => {
    if (!canUseAppUpdates()) return;
    const timer = window.setTimeout(() => void checkUpdate(true), 1_500);
    return () => window.clearTimeout(timer);
  }, [checkUpdate]);

  useEffect(() => {
    setName(profile.displayName);
  }, [profile.displayName]);

  useEffect(() => {
    let alive = true;
    void listRecentRooms(5).then((rows) => {
      if (alive) {
        setRecent(rows);
      }
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!initialCode) {
      return;
    }
    setJoinValue(initialCode.code);
    setJoinError(null);
    joinRef.current?.focus();
    onCodeConsumed?.();
  }, [initialCode, onCodeConsumed]);

  const saveName = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setNameBusy(true);
    const ok = await onRename(name);
    setNameBusy(false);
    if (ok) {
      notify('Имя сохранено');
    } else {
      notify(`Имя должно быть от ${NAME_MIN} до ${NAME_MAX} символов`);
    }
  };

  const submitJoin = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const code = parseRoomInput(joinValue);
    if (!code) {
      setJoinError('Введите короткий код, длинный код на R или ссылку на комнату');
      joinRef.current?.focus();
      return;
    }
    const rawPassword = joinPassword.trim();
    const normalized = rawPassword ? normalizePassword(rawPassword) : null;
    if (rawPassword && !normalized) {
      setJoinError('Пароль от 4 до 64 символов');
      return;
    }
    setJoinError(null);
    onJoin(code, normalized);
  };

  const setMode = (mode: RoomMode) => setCreation((current) => ({ ...current, mode }));

  const submitCreate = () => {
    const rawPassword = password.trim();
    const normalized = rawPassword ? normalizePassword(rawPassword) : null;
    if (rawPassword && !normalized) {
      setCreateError('Пароль от 4 до 64 символов');
      return;
    }
    setCreateError(null);
    onCreate({ ...roomOptions, title: title.trim(), knock, password: normalized });
  };

  return (
    <div className="hw-home" data-hw-region="home">
      <div className="hw-home-scroll">
        <header className="hw-home-hero">
          <BrandMark size={52} />
          <div>
            <h1>HeliWatch</h1>
            <p>Смотрите вместе — сайт или файл, с синхронизацией и голосом.</p>
          </div>
          <span className="hw-brand-version">{__APP_VERSION__}</span>
        </header>

        {update?.status === 'available' && (
          <button type="button" className="hw-toggle" onClick={onOpenSettings}>
            <Icon name="sync" size={18} />
            <span>
              <strong>Доступно обновление {update.version}</strong>
              <small>Открыть настройки обновлений</small>
            </span>
          </button>
        )}

        <nav className="hw-navgrid" aria-label="Разделы">
          <button type="button" className="hw-navbtn" onClick={onOpenProfile}>
            <Icon name="users" size={20} />
            <span>
              <strong>Профиль</strong>
              <small>{profile.displayName}</small>
            </span>
          </button>
          <button type="button" className="hw-navbtn" onClick={onOpenFriends}>
            <Icon name="users" size={20} />
            <span>
              <strong>Друзья</strong>
              <small>
                {friendsCount > 0 ? `${friendsCount} в друзьях` : 'пригласить по ссылке'}
              </small>
            </span>
            {pendingFriends > 0 ? <span className="hw-unread">{pendingFriends}</span> : null}
          </button>
          <button type="button" className="hw-navbtn" onClick={onOpenDm}>
            <Icon name="chat" size={20} />
            <span>
              <strong>Личные</strong>
              <small>{unreadDm > 0 ? `${unreadDm} новых` : 'отдельно от комнаты'}</small>
            </span>
            {unreadDm > 0 ? <span className="hw-unread">{unreadDm}</span> : null}
          </button>
          <button type="button" className="hw-navbtn" onClick={onOpenStats}>
            <Icon name="history" size={20} />
            <span>
              <strong>Статистика</strong>
              <small>время вместе</small>
            </span>
          </button>
          <button type="button" className="hw-navbtn" onClick={onOpenSettings}>
            <Icon name="settings" size={20} />
            <span>
              <strong>Настройки</strong>
              <small>акцент, TURN, бэкап</small>
            </span>
          </button>
        </nav>

        <section className="hw-card">
          <div className="hw-card-head">
            <Icon name="users" size={18} />
            <h2>Вы в комнате</h2>
          </div>
          <form className="hw-inlineform" onSubmit={saveName}>
            <input
              className="hw-field"
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={NAME_MAX}
              aria-label="Ваше имя"
              placeholder="Как вас зовут"
            />
            <button type="submit" className="hw-ghost" disabled={nameBusy}>
              Сохранить
            </button>
          </form>
          <div className="hw-idrow">
            <span>
              Отпечаток <b>{identity.fingerprint}</b>
            </span>
            <span className={persisted ? 'hw-storage' : 'hw-storage is-warn'}>
              {persisted ? 'ключ в SQLite' : 'предпросмотр: данные не сохраняются'}
            </span>
          </div>
        </section>

        <LobbyList
          cards={lobby.cards}
          phase={lobby.phase}
          error={lobby.error}
          strategy={lobby.strategy}
          onJoin={(code, cardPassword) => onJoin(code, cardPassword)}
          onRefresh={lobby.refresh}
        />

        <section className="hw-card">
          <div className="hw-card-head">
            <Icon name="play" size={18} />
            <h2>Создать комнату</h2>
          </div>
          <div className="hw-modes" role="radiogroup" aria-label="Режим комнаты">
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'site'}
              className={`hw-mode${mode === 'site' ? ' is-active' : ''}`}
              onClick={() => setMode('site')}
            >
              <strong>Сайт или стриминг</strong>
              <span>YouTube, Rutube и другие сайты. Воспроизведение, перемотка и скорость синхронизируются.</span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'local'}
              className={`hw-mode${mode === 'local' ? ' is-active' : ''}`}
              onClick={() => setMode('local')}
            >
              <strong>Свой файл у каждого</strong>
              <span>У каждого своя копия видео. Синхронизируется воспроизведение — сам файл не передаётся.</span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={stream}
              className={`hw-mode${stream ? ' is-active' : ''}`}
              onClick={() => setMode('stream')}
            >
              <strong>Раздать видео с моего телефона</strong>
              <span>Только напрямую по WebRTC, до двух зрителей. Зрителям не нужно скачивать файл.</span>
            </button>
          </div>

          <div className="hw-create-grid">
            <label className="hw-create-row">
              <span>Подключение</span>
              <select
                className="hw-field"
                aria-label="Подключение"
                aria-describedby="hw-create-connection-hint"
                value={relay ? 'relay' : 'direct'}
                disabled={stream}
                onChange={(event) => {
                  const preferRelay = event.target.value === 'relay';
                  setCreation((current) => ({ ...current, preferRelay }));
                }}
              >
                {!stream && <option value="relay">Через реле (рекомендуется)</option>}
                <option value="direct">Напрямую (WebRTC)</option>
              </select>
              <small id="hw-create-connection-hint" className="hw-note">
                {stream
                  ? 'Публичные реле не рассчитаны на раздачу видео.'
                  : relay
                    ? 'Подходит для разных сетей и VPN, если доступны публичные реле. Через них идут синхронизация, чат с фото, аватары и голос.'
                    : 'Связь по WebRTC. В разных сетях или с VPN подключение может не установиться.'}
              </small>
            </label>
            <label className="hw-create-row">
              <span>Название</span>
              <input
                className="hw-field"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                maxLength={48}
                placeholder={`Комната ${mode === 'site' ? 'по коду' : stream ? 'с раздачей' : 'с файлом'}`}
              />
            </label>
            <label className="hw-create-row">
              <span>Участников</span>
              <select
                className="hw-field"
                value={limit}
                onChange={(event) => {
                  const requestedLimit = Number(event.target.value);
                  setCreation((current) => ({ ...current, limit: requestedLimit }));
                }}
                disabled={stream}
                aria-label="Максимум участников"
              >
                {[2, 3, 4, 5, 6].map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <label className="hw-create-row">
              <span>Пароль</span>
              <input
                className="hw-field"
                value={password}
                onChange={(event) => {
                  setPassword(event.target.value);
                  setCreateError(null);
                }}
                type="password"
                autoComplete="off"
                maxLength={64}
                placeholder="без пароля"
              />
            </label>
          </div>

          <div className="hw-toggles">
            <button
              type="button"
              className={`hw-toggle${closed ? ' is-on' : ''}`}
              aria-pressed={closed}
              disabled={relay}
              onClick={() => setCreation((current) => ({ ...current, directClosed: !current.directClosed }))}
            >
              <Icon name="lock" size={15} />
              <span>
                <strong>Закрытая</strong>
                <small>
                  {relay
                    ? 'комнаты через реле не публикуются в лобби · вход по коду или ссылке'
                    : 'скрывает комнату из лобби · вход по коду или ссылке'}
                </small>
              </span>
            </button>
            <button
              type="button"
              className={`hw-toggle${knock ? ' is-on' : ''}`}
              aria-pressed={knock}
              onClick={() => setKnock((value) => !value)}
            >
              <Icon name="door" size={15} />
              <span>
                <strong>Стучаться</strong>
                <small>новых пускаем только после подтверждения</small>
              </span>
            </button>
          </div>

          {createError && <p className="hw-formerror">{createError}</p>}
          {!closed && (
            <p className="hw-note">
              Комната открытая и появится в лобби. Карточка исчезнет при заполнении,
              закрытии или через 70 секунд после ухода хоста.
            </p>
          )}
          {password.trim() && (
            <p className="hw-note">
              Гостям понадобятся код и пароль. Передайте пароль отдельно: его нет в ссылке.
            </p>
          )}
          {stream && (
            <p className="hw-note">
              Раздача сильнее расходует заряд телефона. Лучше выбирать MP4 или WebM:
              MKV может не воспроизводиться.
            </p>
          )}
          <button type="button" className="hw-primary" onClick={submitCreate}>
            Создать комнату и получить код
          </button>
        </section>

        <section className="hw-card">
          <div className="hw-card-head">
            <Icon name="link" size={18} />
            <h2>Войти по коду</h2>
          </div>
          <form className="hw-inlineform" onSubmit={submitJoin}>
            <input
              ref={joinRef}
              className={`hw-field hw-codeinput${joinError ? ' is-invalid' : ''}`}
              value={joinValue}
              onChange={(event) => {
                setJoinValue(event.target.value);
                setJoinError(null);
              }}
              placeholder="Короткий код, R-код или ссылка"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              inputMode="text"
              aria-label="Код или ссылка на комнату"
              aria-invalid={Boolean(joinError)}
            />
            <button type="submit" className="hw-primary hw-primary--compact">
              Войти
            </button>
          </form>
          <form className="hw-inlineform" onSubmit={submitJoin}>
            <input
              className="hw-field"
              value={joinPassword}
              onChange={(event) => {
                setJoinPassword(event.target.value);
                setJoinError(null);
              }}
              type="password"
              autoComplete="off"
              maxLength={64}
              placeholder="Пароль, если его задал хост"
              aria-label="Пароль комнаты (если есть)"
            />
          </form>
          {joinError && <p className="hw-formerror">{joinError}</p>}
          <p className="hw-note">
            Короткий код — для прямой комнаты, длинный на R — для комнаты через реле.
            Ссылка <code>heliwatch://r/&lt;код&gt;</code> подставит код. Если хост задал
            пароль, введите его отдельно.
          </p>
        </section>

        {recent.length > 0 && (
          <section className="hw-card">
            <div className="hw-card-head">
              <Icon name="reload" size={18} />
              <h2>Недавние комнаты</h2>
            </div>
            <ul className="hw-recent">
              {recent.map((room) => (
                <li key={room.code}>
                  <button
                    type="button"
                    className="hw-recent-row"
                    onClick={() => onOpenRecent(room.code, room.mode)}
                  >
                    <span className="hw-recent-code">{room.code}</span>
                    <span className="hw-recent-mode">
                      {room.mode === 'site'
                        ? 'сайт'
                        : room.mode === 'stream'
                          ? 'раздача'
                          : 'файл'}
                    </span>
                    <span className="hw-recent-time">{relativeTime(room.lastJoinAt)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        <footer className="hw-home-footer">
          <span className="hw-dot is-live" />
          <span>
            Реле передают данные комнаты и голос, но не само видео. Видео с сайта или из своего
            файла каждый воспроизводит отдельно; раздача видео хоста возможна только напрямую.
          </span>
        </footer>
      </div>
    </div>
  );
}
