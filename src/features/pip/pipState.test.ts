import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ASPECT,
  PIP_MAX_ASPECT,
  PIP_MIN_ASPECT,
  formatPipUptime,
  notificationActions,
  pipActions,
  pipAspect,
  pipMessageLine,
  sessionPayload,
  sessionSignature,
  shouldEnterPip,
} from './pipState';

describe('pipAspect', () => {
  it('берёт пропорции видео', () => {
    expect(pipAspect(1920, 1080)).toBeCloseTo(16 / 9, 5);
    expect(pipAspect(1080, 1920)).toBeCloseTo(9 / 16, 5);
  });

  it('мусор, нули и отрицательные значения дают 16:9', () => {
    expect(pipAspect(0, 0)).toBe(DEFAULT_ASPECT);
    expect(pipAspect(undefined, 1080)).toBe(DEFAULT_ASPECT);
    expect(pipAspect(Number.NaN, 1080)).toBe(DEFAULT_ASPECT);
    expect(pipAspect(-1920, 1080)).toBe(DEFAULT_ASPECT);
  });

  it('обрезает слишком узкие и слишком широкие кадры по лимитам Android', () => {
    expect(pipAspect(100, 1000)).toBe(PIP_MIN_ASPECT);
    expect(pipAspect(4000, 100)).toBe(PIP_MAX_ASPECT);
  });
});

describe('pipActions', () => {
  it('на паузе предлагает play, при воспроизведении — pause', () => {
    const paused = pipActions({ playing: false, micOn: false, micAvailable: true });
    expect(paused[0]).toMatchObject({ id: 'toggle', icon: 'play', label: 'Играть' });

    const playing = pipActions({ playing: true, micOn: true, micAvailable: true });
    expect(playing[0]).toMatchObject({ id: 'toggle', icon: 'pause', label: 'Пауза' });
    expect(playing[1]).toMatchObject({ id: 'mic', icon: 'mic', active: true });
  });

  it('без голоса микрофонной кнопки нет, но «развернуть» остаётся', () => {
    const actions = pipActions({ playing: false, micOn: false, micAvailable: false });
    expect(actions.map((action) => action.id)).toEqual(['toggle', 'expand']);
  });

  it('в уведомлении есть выход из комнаты и нет «развернуть»', () => {
    const actions = notificationActions({ playing: true, micOn: false, micAvailable: true });
    const ids = actions.map((action) => action.id);
    expect(ids).toContain('leave');
    expect(ids).not.toContain('expand');
    expect(ids).toEqual(['toggle', 'mic', 'leave']);
  });
});

describe('shouldEnterPip', () => {
  it('без комнаты вход запрещён', () => {
    expect(shouldEnterPip({ roomActive: false, pipSupported: true, inPip: false })).toEqual({
      ok: false,
      reason: 'Сначала войдите в комнату',
    });
  });

  it('без поддержки PiP на устройстве вход запрещён', () => {
    expect(shouldEnterPip({ roomActive: true, pipSupported: false, inPip: false })).toEqual({
      ok: false,
      reason: 'Устройство не поддерживает PiP',
    });
  });

  it('в комнате на поддерживаемом устройстве вход разрешён', () => {
    expect(shouldEnterPip({ roomActive: true, pipSupported: true, inPip: false })).toEqual({
      ok: true,
    });
  });
});

describe('pipMessageLine', () => {
  it('сжимает пробелы и обрезает длинный текст', () => {
    expect(pipMessageLine({ kind: 'text', text: '  привет   всем ' })).toBe('привет всем');
    const long = pipMessageLine({ kind: 'text', text: 'x'.repeat(300) });
    expect(long).toHaveLength(120);
    expect(long.endsWith('…')).toBe(true);
  });

  it('для фото и пустого чата даёт понятную подпись', () => {
    expect(pipMessageLine({ kind: 'image', text: '' })).toBe('Фото в чате');
    expect(pipMessageLine(null)).toBe('Чат комнаты');
    expect(pipMessageLine({ kind: 'text', text: '   ' })).toBe('Чат комнаты');
  });
});

describe('formatPipUptime', () => {
  it('форматирует время в комнате', () => {
    expect(formatPipUptime(0)).toBe('0:00');
    expect(formatPipUptime(65_000)).toBe('1:05');
    expect(formatPipUptime(3_725_000)).toBe('1:02:05');
    expect(formatPipUptime(Number.NaN)).toBe('0:00');
  });
});

describe('sessionPayload', () => {
  const base = {
    code: 'ABC123',
    title: '  Комната  ',
    mode: 'site' as const,
    roomActive: true,
    hasMedia: true,
    playing: true,
    micOn: false,
    message: 'привет\nвсем',
    videoWidth: 1920.4,
    videoHeight: 1080.6,
  };

  it('нормализует строки и округляет размеры', () => {
    const payload = sessionPayload(base);
    expect(payload.message).toBe('привет всем');
    expect(payload.videoWidth).toBe(1920);
    expect(payload.videoHeight).toBe(1081);
    expect(payload.title).toBe('  Комната  ');
  });

  it('одинаковый снимок даёт одинаковую подпись, а изменившийся — разную', () => {
    const first = sessionSignature(sessionPayload(base));
    const second = sessionSignature(sessionPayload({ ...base }));
    expect(second).toBe(first);

    const paused = sessionSignature(sessionPayload({ ...base, playing: false }));
    expect(paused).not.toBe(first);

    const muted = sessionSignature(sessionPayload({ ...base, micOn: true }));
    expect(muted).not.toBe(first);

    const otherMessage = sessionSignature(sessionPayload({ ...base, message: 'другое' }));
    expect(otherMessage).not.toBe(first);
  });

  it('смена источника с тем же названием обновляет медиасессию, удаление очищает ключ', () => {
    const first = sessionPayload({ ...base, mediaKey: 'blob:first', position: 10 });
    const second = sessionPayload({ ...base, mediaKey: 'blob:second', position: 10 });
    expect(sessionSignature(second)).not.toBe(sessionSignature(first));
    expect(sessionPayload({ ...base, mediaKey: 'blob:first', hasMedia: false }).mediaKey).toBe('');
  });

  it('не пропускает отрицательные размеры кадра', () => {
    const payload = sessionPayload({ ...base, videoWidth: -10, videoHeight: -5 });
    expect(payload.videoWidth).toBe(0);
    expect(payload.videoHeight).toBe(0);
  });

  it('настройка PiP входит в снимок и меняет подпись (этап 7)', () => {
    expect(sessionPayload(base).pipEnabled).toBe(true);
    const disabled = sessionPayload({ ...base, pipEnabled: false });
    expect(disabled.pipEnabled).toBe(false);
    expect(sessionSignature(disabled)).not.toBe(sessionSignature(sessionPayload(base)));
  });

  it('позиция и длительность уходят в медиаплеер (этап 9)', () => {
    const payload = sessionPayload({ ...base, position: 61.5, duration: 300 });
    expect(payload.positionMs).toBe(61500);
    expect(payload.durationMs).toBe(300000);
    expect(sessionPayload({ ...base, position: -4 }).positionMs).toBe(0);
    expect(sessionPayload({ ...base, duration: Number.NaN }).durationMs).toBe(0);
  });

  it('не предлагает перемотку эфира и сбрасывает позицию при удалении источника', () => {
    const media = { ...base, position: 35, duration: 60, playbackRate: 1.5 };
    expect(sessionPayload(media)).toMatchObject({ canSeek: true, playbackRate: 1.5 });
    expect(sessionPayload({ ...media, canControl: false })).toMatchObject({ canSeek: false });
    expect(sessionPayload({ ...media, duration: 0 })).toMatchObject({ canSeek: false });
    expect(sessionPayload({ ...media, hasMedia: false, voiceActive: true })).toMatchObject({
      playing: false, hasMedia: false, canControl: false, positionMs: 0, durationMs: 0, voiceActive: true,
    });
  });

  it('пока играем, подпись не дёргается каждую секунду; на паузе позиция точная', () => {
    const playing = sessionPayload({ ...base, position: 10, duration: 300 });
    const playingLater = sessionPayload({ ...base, position: 10.5, duration: 300 });
    expect(sessionSignature(playingLater)).toBe(sessionSignature(playing));
    const nextBucket = sessionPayload({ ...base, position: 12, duration: 300 });
    expect(sessionSignature(nextBucket)).not.toBe(sessionSignature(playing));
    const paused = sessionPayload({ ...base, playing: false, position: 10 });
    const pausedLater = sessionPayload({ ...base, playing: false, position: 10.5 });
    expect(sessionSignature(pausedLater)).not.toBe(sessionSignature(paused));
  });
});
