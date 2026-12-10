import { describe, expect, it, vi } from 'vitest';
import {
  ACCENT_C_MIN,
  ACCENT_DEADBAND,
  ACCENT_FALLBACK,
  ACCENT_L_MAX,
  ACCENT_L_MIN,
  ACCENT_MIN_CONTRAST,
  ACCENT_SAMPLE_MS,
  ACCENT_SAMPLE_PIP_MS,
  ACCENT_BACKGROUND,
  AccentController,
  FALLBACK_ACCENT,
  accentCssVariables,
  accentFromSiteFrame,
  applyAccentToDocument,
  averageFrameColor,
  framePalette,
  contrastRatio,
  correctAccent,
  deltaE,
  hexToRgb,
  oklchToRgb,
  rgbToHex,
  rgbToOklch,
  sampleVideoFrame,
  type AccentColor,
} from './accent';

describe('акцент: цветовая математика', () => {
  it('переводит hex в rgb и обратно', () => {
    expect(hexToRgb('#6ff0c4')).toEqual({ r: 111, g: 240, b: 196 });
    expect(rgbToHex({ r: 111, g: 240, b: 196 })).toBe('#6ff0c4');
    expect(hexToRgb('nope')).toBeNull();
  });

  it('OKLCH-конверсия сохраняет цвет в пределах округления', () => {
    const original = { r: 220, g: 70, b: 90 };
    const restored = oklchToRgb(rgbToOklch(original));
    expect(Math.abs(restored.r - original.r)).toBeLessThanOrEqual(1);
    expect(Math.abs(restored.g - original.g)).toBeLessThanOrEqual(1);
    expect(Math.abs(restored.b - original.b)).toBeLessThanOrEqual(1);
  });

  it('коррекция держит L и C в безопасном диапазоне', () => {
    for (const color of [
      { r: 255, g: 255, b: 255 },
      { r: 2, g: 2, b: 2 },
      { r: 128, g: 128, b: 128 },
      { r: 200, g: 40, b: 40 },
      { r: 30, g: 80, b: 220 },
    ]) {
      const accent = correctAccent(color);
      expect(accent.lch.l).toBeGreaterThanOrEqual(ACCENT_L_MIN - 0.001);
      expect(accent.lch.l).toBeLessThanOrEqual(ACCENT_L_MAX + 0.001);
      expect(accent.lch.c).toBeGreaterThanOrEqual(ACCENT_C_MIN - 0.001);
      expect(contrastRatio(accent.rgb, ACCENT_BACKGROUND)).toBeGreaterThanOrEqual(
        ACCENT_MIN_CONTRAST,
      );
    }
  });

  it('серый и белый цвет превращаются в мятный оттенок, а не в грязь', () => {
    const mintHue = rgbToOklch(FALLBACK_ACCENT.rgb).h;
    const gray = correctAccent({ r: 128, g: 128, b: 128 });
    expect(Math.abs(gray.lch.h - mintHue)).toBeLessThan(2);
    expect(gray.lch.c).toBeGreaterThanOrEqual(0.1);
  });

  it('дедбенд считает ΔE, а не разницу каналов', () => {
    const base = { r: 100, g: 180, b: 160 };
    expect(deltaE(base, base)).toBe(0);
    expect(deltaE(base, { r: 110, g: 185, b: 165 })).toBeLessThan(ACCENT_DEADBAND);
    expect(deltaE(base, { r: 240, g: 30, b: 40 })).toBeGreaterThan(ACCENT_DEADBAND);
  });

  it('средний цвет игнорирует чёрные поля и прозрачные пиксели', () => {
    const data = new Uint8ClampedArray([
      0, 0, 0, 255,
      0, 0, 0, 255,
      200, 60, 40, 255,
      0, 0, 0, 0,
    ]);
    const rgb = averageFrameColor(data);
    expect(rgb).not.toBeNull();
    expect(rgb?.r).toBeGreaterThan(150);
  });

  it('полностью чёрный кадр — это отсутствие цвета', () => {
    const data = new Uint8ClampedArray(16 * 4);
    expect(averageFrameColor(data)).toBeNull();
  });
});

describe('акцент: события и CSS', () => {
  it('сохраняет разные цвета кадра при неизменном среднем', () => {
    const data = new Uint8Array([240, 30, 40, 255, 30, 50, 230, 255, 30, 200, 70, 255, 220, 180, 30, 255]);
    const colors = framePalette(data, 2, 2);
    expect(colors).toEqual([{ r: 240, g: 30, b: 40 }, { r: 30, g: 50, b: 230 }, { r: 30, g: 200, b: 70 }, { r: 220, g: 180, b: 30 }]);
    const controller = new AccentController();
    const average = averageFrameColor(data)!;
    controller.push(average, 1000, colors);
    const before = accentCssVariables(controller.currentAccent);
    controller.push(average, 4000, [...colors].reverse());
    expect(accentCssVariables(controller.currentAccent)).not.toEqual(before);
    expect(accentFromSiteFrame({ rgb: average, colors }).colors).toEqual(colors);
    expect(accentFromSiteFrame({ rgb: average, colors: [null, ...colors.slice(1)] }).colors).toBeUndefined();
  });
  it('разбирает кадр из site-hook и tainted-сигнал', () => {
    expect(accentFromSiteFrame({ rgb: { r: 10, g: 200, b: 120 }, w: 640, h: 360 })).toEqual({
      rgb: { r: 10, g: 200, b: 120 },
      tainted: false,
    });
    expect(accentFromSiteFrame({ rgb: null })).toEqual({ rgb: null, tainted: true });
    expect(accentFromSiteFrame({ rgb: { r: 999, g: 0, b: 0 } })).toEqual({
      rgb: null,
      tainted: false,
    });
    expect(accentFromSiteFrame(undefined)).toEqual({ rgb: null, tainted: false });
  });

  it('возвращает прежний тёмный фон и мятные кнопки без видео', () => {
    expect(accentCssVariables(FALLBACK_ACCENT)).toEqual({
      '--hw-ambient-start': '#1a3330',
      '--hw-ambient-end': '#091216',
      '--hw-ambient-glow': '#1a3330',
      '--hw-ambient-bloom': '#091216',
      '--hw-action-color': '#6ff0c4',
    });
    const red = accentCssVariables(correctAccent({ r: 210, g: 40, b: 40 }));
    const blue = accentCssVariables(correctAccent({ r: 30, g: 60, b: 220 }));
    expect(red['--hw-ambient-start']).not.toBe(blue['--hw-ambient-start']);
    expect(red['--hw-ambient-end']).not.toBe(blue['--hw-ambient-end']);
    expect(red['--hw-action-color']).not.toBe(blue['--hw-action-color']);
  });

  it('кнопки берут цвет области кадра, включая фиолетовый и нейтральный', () => {
    for (const rgb of [{ r: 100, g: 30, b: 180 }, { r: 230, g: 60, b: 40 }, { r: 40, g: 100, b: 220 }]) {
      const variables = accentCssVariables({ ...correctAccent(rgb), palette: [rgb, rgb, rgb, rgb] });
      const action = hexToRgb(variables['--hw-action-color']!)!;
      const hueDistance = Math.abs(((rgbToOklch(action).h - rgbToOklch(rgb).h + 540) % 360) - 180);
      expect(hueDistance).toBeLessThan(3);
      expect(contrastRatio(action, { r: 77, g: 80, b: 84 })).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(action, { r: 8, g: 16, b: 23 })).toBeGreaterThanOrEqual(4.5);
    }
    const grey = { r: 120, g: 120, b: 120 };
    const neutral = accentCssVariables({ ...correctAccent(grey), palette: [grey, grey, grey, grey] });
    expect(rgbToOklch(hexToRgb(neutral['--hw-action-color']!)!).c).toBeLessThan(0.01);
  });

  it('пишет одну палитру в документ, не сбрасывая её при входе и выходе из PiP', () => {
    const setProperty = vi.fn();
    const dataset: Record<string, string> = {};
    vi.stubGlobal('document', { documentElement: { style: { setProperty }, dataset } });
    try {
      const controller = new AccentController({ apply: applyAccentToDocument });
      controller.push({ r: 230, g: 45, b: 28 }, 1000);
      expect(controller.currentAccent.hex).not.toBe(ACCENT_FALLBACK);
      expect(setProperty.mock.calls).toEqual(Object.entries(accentCssVariables(controller.currentAccent)));
      expect(dataset.hwAmbientFrame).toBe('true');

      setProperty.mockClear();
      controller.setPip(true);
      controller.setPip(false);
      expect(setProperty).not.toHaveBeenCalled();

      controller.setEnabled(false);
      expect(setProperty.mock.calls).toEqual(Object.entries(accentCssVariables(FALLBACK_ACCENT)));
      expect(dataset.hwAmbientFrame).toBe('false');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('даже самый яркий кадр даёт тёмное оформление с запасом контраста', () => {
    const ink = hexToRgb('#e9fffa')!;
    // Белый ограничивает максимальную яркость по каждому RGB-каналу.
    const brightest = accentCssVariables({ ...FALLBACK_ACCENT, hex: '#ffffff', rgb: { r: 255, g: 255, b: 255 } });
    for (const [key, hex] of Object.entries(brightest)) {
      if (key === '--hw-action-color') continue;
      expect(contrastRatio(hexToRgb(hex)!, ink)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(hexToRgb(hex)!, hexToRgb('#b6c6c2')!)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('локальный <video> без кадра не считается tainted', () => {
    const video = { videoWidth: 0, videoHeight: 0 } as HTMLVideoElement;
    expect(sampleVideoFrame(video)).toEqual({ rgb: null, tainted: false });
  });
});

describe('AccentController', () => {
  function makeController(nowRef: { value: number }, applied: AccentColor[]) {
    return new AccentController({
      now: () => nowRef.value,
      apply: (accent) => applied.push(accent),
    });
  }

  it('применяет не чаще интервала и переключается на 2 с в PiP', () => {
    const nowRef = { value: 1000 };
    const applied: AccentColor[] = [];
    const controller = makeController(nowRef, applied);
    // Первый кадр применяется сразу: lastAppliedAt = 0.
    controller.push({ r: 220, g: 60, b: 60 }, nowRef.value);
    expect(applied).toHaveLength(1);
    nowRef.value += 500;
    controller.push({ r: 30, g: 60, b: 220 }, nowRef.value);
    expect(applied).toHaveLength(1);
    nowRef.value += 1200;
    controller.push({ r: 30, g: 60, b: 220 }, nowRef.value);
    expect(applied).toHaveLength(2);

    controller.setPip(true);
    const pipApplied = applied.length;
    nowRef.value += ACCENT_SAMPLE_MS;
    controller.push({ r: 30, g: 200, b: 120 }, nowRef.value);
    expect(applied.length).toBe(pipApplied);
    nowRef.value += ACCENT_SAMPLE_PIP_MS - ACCENT_SAMPLE_MS + 1;
    controller.push({ r: 30, g: 200, b: 120 }, nowRef.value);
    expect(applied.length).toBe(pipApplied + 1);
  });

  it('не перерисовывает тему из-за ΔE меньше дедбенда', () => {
    const nowRef = { value: 10_000 };
    const applied: AccentColor[] = [];
    const controller = makeController(nowRef, applied);
    // EMA сходится к цвету за несколько кадров; дедбенд проверяем на
    // установившемся акценте, а не на первом переходе от мятного.
    for (let step = 0; step < 12; step += 1) {
      nowRef.value += ACCENT_SAMPLE_MS + 1;
      controller.push({ r: 220, g: 60, b: 60 }, nowRef.value);
    }
    const settled = applied.length;
    nowRef.value += ACCENT_SAMPLE_MS + 1;
    controller.push({ r: 221, g: 61, b: 60 }, nowRef.value);
    expect(applied.length).toBe(settled);
  });

  it('пауза и пропуски кадров сохраняют палитру до явного сброса', () => {
    const nowRef = { value: 20_000 };
    const applied: AccentColor[] = [];
    const controller = makeController(nowRef, applied);
    controller.push({ r: 220, g: 60, b: 60 }, nowRef.value);
    expect(applied.at(-1)?.hex).not.toBe(ACCENT_FALLBACK);
    const last = controller.currentAccent;
    nowRef.value += ACCENT_SAMPLE_MS + 1;
    controller.push(null, nowRef.value);
    expect(controller.currentAccent).toBe(last);
    nowRef.value += 60_000;
    controller.push(null, nowRef.value);
    expect(controller.currentAccent).toBe(last);
    controller.reset();
    expect(controller.currentAccent.hex).toBe(ACCENT_FALLBACK);
  });

  it('выключенный акцент не реагирует на кадры и сразу сбрасывается', () => {
    const nowRef = { value: 30_000 };
    const applied: AccentColor[] = [];
    const controller = makeController(nowRef, applied);
    controller.push({ r: 220, g: 60, b: 60 }, nowRef.value);
    controller.setEnabled(false);
    expect(applied.at(-1)?.hex).toBe(ACCENT_FALLBACK);
    nowRef.value += 5000;
    controller.push({ r: 20, g: 200, b: 90 }, nowRef.value);
    expect(applied.at(-1)?.hex).toBe(ACCENT_FALLBACK);
  });

  it('EMA не даёт скачка между соседними кадрами', () => {
    const nowRef = { value: 40_000 };
    const applied: AccentColor[] = [];
    const controller = makeController(nowRef, applied);
    controller.push({ r: 230, g: 60, b: 60 }, nowRef.value);
    const red = applied.at(-1);
    nowRef.value += ACCENT_SAMPLE_MS + 1;
    controller.push({ r: 30, g: 70, b: 230 }, nowRef.value);
    const blue = applied.at(-1);
    expect(red && blue).toBeTruthy();
    if (red && blue) {
      const ratio = blue.lch.l / Math.max(0.0001, red.lch.l);
      expect(ratio).toBeLessThan(2);
    }
  });
});
