import { Icon } from '../../app/icons';
import { canUseAppUpdates } from '../../native/appUpdate';
import { useAppUpdateStore } from '../../stores/appUpdate';

export function AppUpdateCard() {
  const { result, busy, message, check, install } = useAppUpdateStore();
  const supported = canUseAppUpdates() && result?.status !== 'unsupported';
  const available = result?.status === 'available' ? result : null;
  const size = available && new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(available.size / 1024 ** 2);
  const progress = busy === 'checking' ? 'Проверяем GitHub…'
    : busy === 'installing' ? 'Скачиваем и проверяем APK…' : null;

  return (
    <section className="hw-card" aria-labelledby="hw-update-title">
      <div className="hw-card-head">
        <Icon name="sync" size={18} />
        <h2 id="hw-update-title">Обновления приложения</h2>
      </div>
      <p className="hw-note">Текущая версия: {__APP_VERSION__}</p>
      {!supported ? (
        <p className="hw-note">Обновления из приложения доступны в релизной Android-сборке HeliWatch для ARM64.</p>
      ) : (
        <>
          {available ? (
            <>
              <p className="hw-note">Доступна версия <strong>{available.version}</strong> · {size} МБ</p>
              <p className="hw-note">После скачивания подтвердите установку в Android.</p>
              <button type="button" className="hw-primary" disabled={busy !== null} onClick={() => void install()}>
                Скачать и установить
              </button>
            </>
          ) : result?.status === 'current' && !busy ? (
            <p className="hw-note" role="status">Установлена актуальная версия.</p>
          ) : !busy && !message ? (
            <p className="hw-note">HeliWatch ищет новые версии на GitHub. APK скачивается только по вашему нажатию.</p>
          ) : null}
          <button type="button" className="hw-ghost" disabled={busy !== null} onClick={() => void check()}>
            Проверить обновления
          </button>
          {(progress || message) && (
            <p className={message?.error ? 'hw-formerror' : 'hw-note'} role="status">{progress ?? message?.text}</p>
          )}
        </>
      )}
    </section>
  );
}
