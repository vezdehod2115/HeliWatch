import { memo, useEffect, useState } from 'react';
import { watchAvatarUrl } from '../../db/repo/media';

interface AvatarProps {
  hash: string | null | undefined;
  name: string;
  color?: string;
  size?: number;
}

/** Аватар из файлового кэша, с инициалами до загрузки или при неверном файле. */
export const Avatar = memo(function Avatar({ hash, name, color = '#6ff0c4', size = 40 }: AvatarProps) {
  const [image, setImage] = useState<{ hash: string; url: string } | null>(null);

  useEffect(() => {
    setImage(null);
    if (hash) {
      return watchAvatarUrl(hash, (url) => {
        setImage((current) => {
          if (!url) return null;
          return current?.hash === hash && current.url === url ? current : { hash, url };
        });
      });
    }
  }, [hash]);

  // При смене автора предыдущая картинка не должна мигать до вызова эффекта.
  const loaded = image?.hash === hash ? image : null;
  const initials = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => Array.from(part)[0]?.toUpperCase() ?? '')
    .join('');
  const tint = /^#[\da-f]{6}$/i.test(color) ? color : '#6ff0c4';

  return (
    <span
      className={`hw-avatar${loaded ? ' is-photo' : ''}`}
      style={{
        width: size,
        height: size,
        background: loaded ? undefined : `color-mix(in srgb, ${tint} 22%, #112225)`,
        fontSize: Math.max(10, Math.round(size * 0.34)),
      }}
      aria-hidden="true"
    >
      {loaded ? (
        <img
          src={loaded.url}
          alt=""
          loading="lazy"
          draggable={false}
          onError={() => setImage((current) => current === loaded ? null : current)}
        />
      ) : initials || '?'}
    </span>
  );
});
