import { describe, expect, it } from 'vitest';
import { matchSharedQuality, qualityPreference } from './sharedQuality';

describe('общее качество комнаты', () => {
  it('сопоставляет разрешение с локальными индексами и поддерживает Allplay и YouTube', () => {
    const options = [
      { id: 'hls:5:1280:720:4000000', label: '720p · 4 Мбит/с' },
      { id: 'hls:0:1920:1080:6000000', label: '1080p' },
      { id: 'auto', label: 'Авто' },
    ];
    expect(qualityPreference(options[0]!)).toBe(720);
    expect(matchSharedQuality(options, 720)?.id).toBe(options[0]!.id);
    expect(matchSharedQuality(options, 'max')?.id).toBe(options[1]!.id);
    expect(matchSharedQuality(options, 'auto')?.id).toBe('auto');
    expect(matchSharedQuality([{ id: 'height:720', label: '720p' }], 720)?.id).toBe('height:720');
    expect(qualityPreference({ id: 'highres', label: 'Максимальное' })).toBe('max');
  });

  it('не подменяет отсутствующий режим ближайшим и не угадывает его из индекса', () => {
    expect(matchSharedQuality([{ id: 'hd1080', label: '1080p' }], 720)).toBeUndefined();
    expect(matchSharedQuality([{ id: 'hd1080', label: '1080p' }], 'auto')).toBeUndefined();
    expect(qualityPreference({ id: 'hls:0', label: 'Неизвестное' })).toBeNull();
  });
});
