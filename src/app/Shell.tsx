import { useCallback, useEffect, useRef, useState } from 'react';
import { HomeScreen } from '../features/lobby/HomeScreen';
import { type RoomSetup } from '../features/lobby/types';
import { DebugZones } from '../features/site/DebugZones';
import { DEV_TOOLS } from './flags';
import { useSiteController } from '../features/site/useSiteController';
import { FriendsScreen } from '../features/friends/FriendsScreen';
import { DmScreen } from '../features/dm/DmScreen';
import { ProfileScreen } from '../features/profile/ProfileScreen';
import { StatsScreen } from '../features/stats/StatsScreen';
import { SettingsScreen } from '../features/settings/SettingsScreen';
import { AboutScreen } from '../features/about/AboutScreen';
import { startRegionSync, type RegionPayload } from '../native/regions';
import { touchRecentRoom } from '../db/repo/rooms';
import { closeStaleSessions } from '../db/repo/stats';
import { pruneOutbox } from '../db/repo/outbox';
import { generateRelayRoomCode, generateRoomCode, parseFriendInput, type RoomMode, type RoomRole } from '../net/protocol';
import { setDmChannelsActive } from '../net/dmChannels';
import { useProfileStore } from '../stores/profile';
import { useFriendsStore } from '../stores/friends';
import { useDmStore } from '../stores/dm';
import { useSettingsStore } from '../stores/settings';
import { setAccentEnabled, startAccentTicker } from '../media/accentRuntime';
import { BrandMark } from './icons';
import { BottomNavigation, type NavigationTab } from './BottomNavigation';
import { createRoomEntry } from './roomEntry';

type RoomComponent = typeof import('../features/room/RoomScreen').RoomScreen;

type RoomRequest = {
  name: 'room';
  code: string;
  role: RoomRole;
  mode: RoomMode | null;
  setup: RoomSetup | null;
  password: string | null;
};

type Screen =
  | { name: 'home' }
  | (RoomRequest & { component: RoomComponent })
  | { name: 'friends'; inviteUserId: string | null }
  | { name: 'dm'; peerUserId: string | null }
  | { name: 'profile' }
  | { name: 'stats' }
  | { name: 'settings' }
  | { name: 'about' };

const TOAST_MS = 3400;

/** Корень приложения: главная, комната, друзья/личка и настройки. */
export function Shell() {
  const site = useSiteController();
  const { onEvent: onSiteEvent, setBackCapture } = site;
  const profileStatus = useProfileStore((state) => state.status);
  const identity = useProfileStore((state) => state.identity);
  const profile = useProfileStore((state) => state.profile);
  const persisted = useProfileStore((state) => state.persisted);
  const profileError = useProfileStore((state) => state.error);
  const loadProfile = useProfileStore((state) => state.load);

  const loadSettings = useSettingsStore((state) => state.load);
  const settingsStatus = useSettingsStore((state) => state.status);
  const accentEnabled = useSettingsStore((state) => state.accentEnabled);
  const chatOpacity = useSettingsStore((state) => state.chatOpacity);

  const pendingFriends = useFriendsStore((state) => state.requests.length);
  const unreadDm = useFriendsStore((state) => state.unreadTotal);
  const refreshFriends = useFriendsStore((state) => state.refresh);
  const loadFriends = useFriendsStore((state) => state.load);

  const [screen, setCurrentScreen] = useState<Screen>({ name: 'home' });
  const [{ enter: loadRoom, cancel: cancelRoomEntry }] = useState(() => createRoomEntry(
    () => import('../features/room/RoomScreen').then(({ RoomScreen }) => RoomScreen),
  ));
  const [zonesOpen, setZonesOpen] = useState(false);
  const [regionPayload, setRegionPayload] = useState<RegionPayload | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [deepPrefill, setDeepPrefill] = useState<{ code: string; at: number } | null>(null);
  const toastTimer = useRef<number | null>(null);
  const lastDeepAt = useRef(0);
  const lastFriendLinkAt = useRef(0);
  const lastNoticeAt = useRef(0);
  const backRootSeen = useRef(site.status.backRootAt);
  const backOverlaySeen = useRef(site.status.backOverlayAt);
  const staleChecked = useRef(false);
  const previousScreenName = useRef<Screen['name']>('home');
  const screenRef = useRef(screen);
  const setScreen = useCallback((next: Screen) => {
    cancelRoomEntry();
    screenRef.current = next;
    setCurrentScreen(next);
  }, [cancelRoomEntry]);

  const notify = useCallback((text: string) => {
    setToast(text);
    if (toastTimer.current !== null) {
      window.clearTimeout(toastTimer.current);
    }
    toastTimer.current = window.setTimeout(() => {
      setToast(null);
      toastTimer.current = null;
    }, TOAST_MS);
  }, []);

  useEffect(() => {
    void loadProfile();
    void loadSettings();
    void loadFriends();
  }, [loadProfile, loadSettings, loadFriends]);

  // Сессии, оборванные прошлым запуском, закрываем временем heartbeat (§5).
  useEffect(() => {
    if (staleChecked.current) {
      return;
    }
    staleChecked.current = true;
    void pruneOutbox().catch(() => undefined);
    void closeStaleSessions().then((count) => {
      if (count > 0) {
        notify(`Закрыто сессий после обрыва: ${count}`);
      }
    });
  }, [notify]);

  // Динамическая палитра: настройка и периодический самплинг кадра.
  useEffect(() => {
    if (settingsStatus !== 'ready') {
      return;
    }
    setAccentEnabled(accentEnabled);
  }, [settingsStatus, accentEnabled]);

  useEffect(() => {
    const stop = startAccentTicker();
    return stop;
  }, []);

  // Прозрачность панели чата — одна CSS-переменная.
  useEffect(() => {
    document.documentElement.style.setProperty(
      '--hw-chat-alpha',
      String(Math.min(1, Math.max(0.55, chatOpacity))),
    );
  }, [chatOpacity]);

  useEffect(
    () => () => {
      cancelRoomEntry();
      if (toastTimer.current !== null) {
        window.clearTimeout(toastTimer.current);
      }
    },
    [cancelRoomEntry],
  );

  // Нативные уведомления (ошибки страницы, инжект, back-root и т.п.).
  const notice = site.status.notice;
  useEffect(() => {
    if (!notice || notice.at === lastNoticeAt.current) {
      return;
    }
    lastNoticeAt.current = notice.at;
    if (screenRef.current.name === 'home') {
      notify(notice.text);
    }
  }, [notice, notify]);

  useEffect(() => {
    const unsubscribe = onSiteEvent((event) => {
      if (event.t === 'app-state' && typeof event.active === 'boolean') {
        // Фон закрывает парные и инвайт-комнаты; возврат возобновляет нужные каналы.
        setDmChannelsActive(event.active);
      } else if (event.t === 'back-root' || event.t === 'back-overlay') {
        cancelRoomEntry();
      } else if (event.t === 'deeplink' && typeof event.friend === 'string' && parseFriendInput(event.friend)) {
        cancelRoomEntry();
      }
    });
    window.addEventListener('popstate', cancelRoomEntry);
    return () => {
      unsubscribe();
      window.removeEventListener('popstate', cancelRoomEntry);
    };
  }, [onSiteEvent, cancelRoomEntry]);

  // Ссылка heliwatch://r/<code>: на главной подставляем код, в комнате игнорируем.
  const deepLink = site.status.deepLink;
  useEffect(() => {
    if (!deepLink || deepLink.at === lastDeepAt.current) {
      return;
    }
    lastDeepAt.current = deepLink.at;
    if (screenRef.current.name === 'home') {
      setDeepPrefill(deepLink);
      notify(`Код из ссылки: ${deepLink.code}`);
    } else {
      notify('Ссылка получена, но вы уже вне главной');
    }
  }, [deepLink, notify]);

  // Ссылка-приглашение heliwatch://f/<userId>: открываем друзей с подстановкой.
  const friendLink = site.status.friendLink;
  useEffect(() => {
    if (!friendLink || friendLink.at === lastFriendLinkAt.current) {
      return;
    }
    lastFriendLinkAt.current = friendLink.at;
    setScreen({ name: 'friends', inviteUserId: friendLink.userId });
    notify('Приглашение в друзья: отправьте заявку');
  }, [friendLink, notify, setScreen]);

  // Системный back: в комнате выходим, на главной снова показываем подсказку.
  useEffect(() => {
    if (site.status.backRootAt <= backRootSeen.current) {
      return;
    }
    backRootSeen.current = site.status.backRootAt;
    if (screenRef.current.name === 'home') {
      notify('Ещё раз «назад» — выход из HeliWatch');
    }
  }, [site.status.backRootAt, notify]);

  const subScreen = screen.name !== 'home' && screen.name !== 'room';

  // Back на обычных экранах: перехватываем у истории сайта, пока экран открыт.
  useEffect(() => {
    if (!subScreen) {
      return;
    }
    setBackCapture(true);
    return () => {
      setBackCapture(false);
    };
  }, [subScreen, setBackCapture]);

  useEffect(() => {
    if (site.status.backOverlayAt <= backOverlaySeen.current) {
      return;
    }
    backOverlaySeen.current = site.status.backOverlayAt;
    const current = screenRef.current;
    if (current.name === 'dm' && useDmStore.getState().activePeer) {
      useDmStore.getState().closePeer();
      void useDmStore.getState().loadPeers();
      setScreen({ name: 'dm', peerUserId: null });
    } else if (current.name === 'stats') {
      setScreen({ name: 'profile' });
    } else if (current.name === 'about') {
      setScreen({ name: 'settings' });
    } else if (current.name !== 'home' && current.name !== 'room') {
      setScreen({ name: 'home' });
    }
  }, [site.status.backOverlayAt, setScreen]);

  // Бейджи друзей обновляем при возвращении на главную.
  useEffect(() => {
    const previous = previousScreenName.current;
    previousScreenName.current = screen.name;
    if (previous !== 'home' && screen.name === 'home') {
      void refreshFriends();
    }
  }, [screen.name, refreshFriends]);

  // Зоны касания: пересчёт при смене экрана и после анимаций панелей.
  const screenKey = screen.name === 'room' ? `room:${screen.code}:${screen.role}` : screen.name;
  useEffect(
    () =>
      startRegionSync(
        () => zonesOpen,
        zonesOpen ? setRegionPayload : undefined,
      ),
    [zonesOpen, screenKey],
  );

  useEffect(() => {
    if (!zonesOpen) {
      setRegionPayload(null);
    }
  }, [zonesOpen]);

  const leaveRoom = useCallback(() => {
    const current = screenRef.current;
    if (current.name === 'room') {
      notify(current.role === 'host' ? 'Комната закрыта' : 'Вы вышли из комнаты');
    }
    setScreen({ name: 'home' });
  }, [notify, setScreen]);

  const enterRoom = useCallback((getRoom: () => RoomRequest) => {
    if (screenRef.current.name !== 'home') return;
    loadRoom(
      (component) => setScreen({ ...getRoom(), component }),
      () => notify('Не удалось открыть комнату. Повторите попытку.'),
    );
  }, [loadRoom, notify, setScreen]);

  const createRoom = useCallback((setup: RoomSetup) => enterRoom(() => {
    const code = setup.relay ? generateRelayRoomCode() : generateRoomCode();
    void touchRecentRoom(code, setup.mode).catch(() => undefined);
    return {
      name: 'room',
      code,
      role: 'host',
      mode: setup.mode,
      setup,
      password: setup.password,
    };
  }), [enterRoom]);

  const joinRoom = useCallback((code: string, password: string | null) => {
    enterRoom(() => ({
      name: 'room',
      code,
      role: 'guest',
      mode: null,
      setup: null,
      password,
    }));
  }, [enterRoom]);

  const openRecent = useCallback((code: string, mode: RoomMode) => {
    enterRoom(() => ({
      name: 'room',
      code,
      role: 'guest',
      mode,
      setup: null,
      password: null,
    }));
  }, [enterRoom]);

  const handleJoined = useCallback((code: string, mode: RoomMode) => {
    void touchRecentRoom(code, mode).catch(() => undefined);
  }, []);

  const navigate = useCallback((tab: NavigationTab) => {
    if (tab === 'friends') {
      setScreen({ name: 'friends', inviteUserId: null });
    } else if (tab === 'dm') {
      useDmStore.getState().closePeer();
      setScreen({ name: 'dm', peerUserId: null });
    } else if (tab === 'profile') {
      setScreen({ name: 'profile' });
    } else if (tab === 'settings') {
      setScreen({ name: 'settings' });
    } else {
      setScreen({ name: 'home' });
    }
  }, [setScreen]);
  const activeTab: NavigationTab = screen.name === 'stats' ? 'profile'
    : screen.name === 'about' ? 'settings'
      : screen.name === 'room' ? 'home' : screen.name;
  const RoomScreen = screen.name === 'room' ? screen.component : null;

  if (profileStatus !== 'ready' || !identity || !profile) {
    return (
      <div className="hw-app">
        <div className="hw-splash" data-hw-region="splash">
          <BrandMark size={64} />
          <h1>HeliWatch</h1>
          {profileStatus === 'error' ? (
            <>
              <p className="hw-formerror">
                {profileError ?? 'Не удалось подготовить профиль и ключи'}
              </p>
              <button type="button" className="hw-primary" onClick={() => void loadProfile()}>
                Повторить
              </button>
            </>
          ) : (
            <p>Готовим ключи и локальную базу…</p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className={`hw-app${screen.name === 'room' ? '' : ' hw-app--navigation'}`}>
      {screen.name === 'home' && (
        <HomeScreen
          profile={profile}
          initialCode={deepPrefill}
          onCreate={createRoom}
          onJoin={joinRoom}
          onOpenRecent={openRecent}
          onCodeConsumed={() => setDeepPrefill(null)}
          onOpenSettings={() => setScreen({ name: 'settings' })}
          onOpenProfile={() => setScreen({ name: 'profile' })}
        />
      )}

      {screen.name === 'friends' && (
        <FriendsScreen
          identity={identity}
          profile={profile}
          initialInviteUserId={screen.inviteUserId}
          onOpenDm={(peerUserId) => setScreen({ name: 'dm', peerUserId })}
          onOpenProfile={() => setScreen({ name: 'profile' })}
          notify={notify}
        />
      )}

      {screen.name === 'dm' && (
        <DmScreen
          identity={identity}
          profile={profile}
          initialPeerUserId={screen.peerUserId}
          onOpenFriends={() => setScreen({ name: 'friends', inviteUserId: null })}
          notify={notify}
        />
      )}

      {screen.name === 'profile' && (
        <ProfileScreen
          identity={identity}
          profile={profile}
          persisted={persisted}
          onOpenFriends={() => setScreen({ name: 'friends', inviteUserId: null })}
          onOpenStats={() => setScreen({ name: 'stats' })}
          notify={notify}
        />
      )}

      {screen.name === 'stats' && <StatsScreen onBack={() => setScreen({ name: 'profile' })} notify={notify} />}

      {screen.name === 'settings' && (
        <SettingsScreen
          onOpenAbout={() => setScreen({ name: 'about' })}
          notify={notify}
        />
      )}

      {screen.name === 'about' && (
        <AboutScreen onBack={() => setScreen({ name: 'settings' })} onOpenSettings={() => setScreen({ name: 'settings' })} />
      )}

      {screen.name === 'room' && RoomScreen && (
        <RoomScreen
          key={`${screen.code}:${screen.role}`}
          code={screen.code}
          role={screen.role}
          initialMode={screen.mode}
          setup={screen.setup}
          password={screen.password}
          identity={identity}
          profile={profile}
          site={site}
          zonesOpen={zonesOpen}
          onToggleZones={() => setZonesOpen((value) => !value)}
          onLeave={leaveRoom}
          onJoined={handleJoined}
          notify={notify}
        />
      )}

      {screen.name !== 'room' && (
        <BottomNavigation
          active={activeTab}
          pendingFriends={pendingFriends}
          unreadDm={unreadDm}
          onNavigate={navigate}
        />
      )}

      {DEV_TOOLS && zonesOpen && (
        <DebugZones
          payload={regionPayload}
          tap={site.status.lastTap}
          onClose={() => setZonesOpen(false)}
        />
      )}

      <div className="hw-toast-slot" role="status" aria-live="polite">
        {toast ? <div className="hw-toast">{toast}</div> : null}
      </div>
    </div>
  );
}
