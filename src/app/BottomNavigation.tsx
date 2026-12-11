import { Icon, type IconName } from './icons';

export type NavigationTab = 'home' | 'friends' | 'dm' | 'profile' | 'settings';

const TABS: { name: NavigationTab; label: string; icon: IconName }[] = [
  { name: 'home', label: 'Комнаты', icon: 'home' },
  { name: 'friends', label: 'Друзья', icon: 'users' },
  { name: 'dm', label: 'Сообщения', icon: 'chat' },
  { name: 'profile', label: 'Профиль', icon: 'person' },
  { name: 'settings', label: 'Настройки', icon: 'settings' },
];

interface BottomNavigationProps {
  active: NavigationTab;
  pendingFriends: number;
  unreadDm: number;
  onNavigate: (tab: NavigationTab) => void;
}

export function BottomNavigation({
  active,
  pendingFriends,
  unreadDm,
  onNavigate,
}: BottomNavigationProps) {
  return (
    <nav className="hw-bottomnav" aria-label="Основные разделы" data-hw-region="navigation">
      <div className="hw-bottomnav-items">
        {TABS.map((tab) => {
          const count = tab.name === 'friends' ? pendingFriends : tab.name === 'dm' ? unreadDm : 0;
          const badgeLabel = tab.name === 'friends' ? 'новых заявок' : 'непрочитанных сообщений';
          return (
            <button
              key={tab.name}
              type="button"
              className={`hw-bottomnav-item${active === tab.name ? ' is-active' : ''}`}
              aria-current={active === tab.name ? 'page' : undefined}
              aria-label={count > 0 ? `${tab.label}, ${badgeLabel}: ${count}` : tab.label}
              onClick={() => onNavigate(tab.name)}
            >
              <span className="hw-bottomnav-icon">
                <Icon name={tab.icon} size={24} />
                {count > 0 && (
                  <span className="hw-bottomnav-badge" aria-hidden="true">
                    {count > 99 ? '99+' : count}
                  </span>
                )}
              </span>
              <span className="hw-bottomnav-label">{tab.label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
