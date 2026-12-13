/*
 * Динамический акцент из кадра видео (§2.5, этап 7).
 *
 * Кадр 16×16 → четыре пространственных цвета → сглаживание → общая палитра
 * фона, чата и панелей. Средний цвет остаётся совместимым со старым site-hook.
 *
 * Пауза и пропущенные кадры сохраняют палитру; выключение настройки и выход
 * из комнаты возвращают базовую тему. В PiP самплинг приостанавливается.
 */

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export interface Lch {
  l: number;
  c: number;
  h: number;
}

export interface AccentColor {
  hex: string;
  rgb: Rgb;
  lch: Lch;
  /** Four spatial colours, kept separately so a red/blue frame does not become grey. */
  palette?: Rgb[];
}

/** Мятный акцент HeliWatch — фоллбэк и «фирменный» цвет (§2.5). */
export const ACCENT_FALLBACK = '#6ff0c4';
/** Фиксированный тёмный ориентир для нормализации цвета кадра. */
export const ACCENT_BACKGROUND: Rgb = { r: 6, g: 32, b: 29 };
export const ACCENT_L_MIN = 0.62;
export const ACCENT_L_MAX = 0.86;
export const ACCENT_C_MIN = 0.06;
export const ACCENT_C_FALLBACK = 0.11;
export const ACCENT_MIN_CONTRAST = 4.5;
export const ACCENT_SAMPLE_MS = 1500;
export const ACCENT_SAMPLE_PIP_MS = 2000;
/** ΔE меньше этого не перерисовываем: мигание раздражает больше пользы. */
export const ACCENT_DEADBAND = 4;
export const ACCENT_EMA_ALPHA = 0.35;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function srgbToLinear(channel: number): number {
  const value = clamp(channel, 0, 255) / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

export function linearToSrgb(channel: number): number {
  const value = clamp(channel, 0, 1);
  const encoded =
    value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055;
  return Math.round(clamp(encoded, 0, 1) * 255);
}

/** Относительная яркость WCAG — она же Y в линейном RGB. */
export function relativeLuminance(rgb: Rgb): number {
  return (
    0.2126 * srgbToLinear(rgb.r) +
    0.7152 * srgbToLinear(rgb.g) +
    0.0722 * srgbToLinear(rgb.b)
  );
}

export function contrastRatio(left: Rgb, right: Rgb): number {
  const a = relativeLuminance(left);
  const b = relativeLuminance(right);
  const lighter = Math.max(a, b);
  const darker = Math.min(a, b);
  return (lighter + 0.05) / (darker + 0.05);
}

export function rgbToOklab(rgb: Rgb): { L: number; a: number; b: number } {
  const r = srgbToLinear(rgb.r);
  const g = srgbToLinear(rgb.g);
  const b = srgbToLinear(rgb.b);
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
  const lRoot = Math.cbrt(l);
  const mRoot = Math.cbrt(m);
  const sRoot = Math.cbrt(s);
  return {
    L: 0.2104542553 * lRoot + 0.793617785 * mRoot - 0.0040720468 * sRoot,
    a: 1.9779984951 * lRoot - 2.428592205 * mRoot + 0.4505937099 * sRoot,
    b: 0.0259040371 * lRoot + 0.7827717662 * mRoot - 0.808675766 * sRoot,
  };
}

export function oklabToRgb(L: number, a: number, b: number): Rgb {
  const lRoot = L + 0.3963377774 * a + 0.2158037573 * b;
  const mRoot = L - 0.1055613458 * a - 0.0638541728 * b;
  const sRoot = L - 0.0894841775 * a - 1.291485548 * b;
  const l = lRoot ** 3;
  const m = mRoot ** 3;
  const s = sRoot ** 3;
  const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const blue = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  return {
    r: linearToSrgb(r),
    g: linearToSrgb(g),
    b: linearToSrgb(blue),
  };
}

export function rgbToOklch(rgb: Rgb): Lch {
  const lab = rgbToOklab(rgb);
  const c = Math.sqrt(lab.a * lab.a + lab.b * lab.b);
  const h = ((Math.atan2(lab.b, lab.a) * 180) / Math.PI + 360) % 360;
  return { l: lab.L, c, h };
}

export function oklchToRgb(lch: Lch): Rgb {
  const radians = (lch.h * Math.PI) / 180;
  return oklabToRgb(lch.l, Math.cos(radians) * lch.c, Math.sin(radians) * lch.c);
}

export function rgbToHex(rgb: Rgb): string {
  return `#${[rgb.r, rgb.g, rgb.b]
    .map((value) => clamp(Math.round(value), 0, 255).toString(16).padStart(2, '0'))
    .join('')}`;
}

export function hexToRgb(hex: string): Rgb | null {
  const match = hex.trim().match(/^#?([0-9a-f]{6})$/i);
  if (!match?.[1]) {
    return null;
  }
  const value = match[1];
  return {
    r: parseInt(value.slice(0, 2), 16),
    g: parseInt(value.slice(2, 4), 16),
    b: parseInt(value.slice(4, 6), 16),
  };
}

/** Мятный оттенок берём из фоллбэка, чтобы «нечего показать» не меняло тему. */
const MINT_LCH = rgbToOklch({ r: 0x6f, g: 0xf0, b: 0xc4 });

/** ΔE в OKLab, умноженный на 100: порог 4 — заметная, но не мигающая разница. */
export function deltaE(left: Rgb, right: Rgb): number {
  const a = rgbToOklab(left);
  const b = rgbToOklab(right);
  return (
    Math.sqrt((a.L - b.L) ** 2 + (a.a - b.a) ** 2 + (a.b - b.b) ** 2) * 100
  );
}

/**
 * Привести цвет кадра к акценту темы. Оттенок сохраняется, светлота
 * зажимается в безопасный диапазон, слишком серый цвет заменяется мятным.
 */
export function correctAccent(rgb: Rgb): AccentColor {
  const source = rgbToOklch(rgb);
  const minted = source.c < 0.05;
  let lch: Lch = {
    l: clamp(source.l, ACCENT_L_MIN, ACCENT_L_MAX),
    c: Math.max(minted ? ACCENT_C_FALLBACK : source.c, ACCENT_C_MIN),
    h: minted ? MINT_LCH.h : source.h,
  };

  // Геймут: уменьшаем насыщенность, пока sRGB не станет допустимым.
  let candidate = oklchToRgb(lch);
  let guard = 0;
  while (!inGamut(candidate) && guard < 24) {
    lch = { ...lch, c: Math.max(ACCENT_C_MIN, lch.c - 0.008) };
    candidate = oklchToRgb(lch);
    guard += 1;
  }
  // Контраст к тёмному фону: поднимаем светлоту в разрешённых границах.
  guard = 0;
  while (
    contrastRatio(candidate, ACCENT_BACKGROUND) < ACCENT_MIN_CONTRAST &&
    lch.l < ACCENT_L_MAX &&
    guard < 24
  ) {
    lch = { ...lch, l: Math.min(ACCENT_L_MAX, lch.l + 0.02) };
    candidate = oklchToRgb(lch);
    guard += 1;
  }

  return { hex: rgbToHex(candidate), rgb: candidate, lch };
}

function inGamut(rgb: Rgb): boolean {
  return [rgb.r, rgb.g, rgb.b].every((value) => value >= 0 && value <= 255);
}

/**
 * Фоллбэк — ровно фирменный мятный `#6ff0c4`, без OKLCH-коррекции: он должен
 * совпадать с `theme.css` и логотипом.
 */
export const FALLBACK_ACCENT: AccentColor = {
  hex: ACCENT_FALLBACK,
  rgb: hexToRgb(ACCENT_FALLBACK) ?? { r: 111, g: 240, b: 196 },
  lch: rgbToOklch(hexToRgb(ACCENT_FALLBACK) ?? { r: 111, g: 240, b: 196 }),
};

/**
 * Средний цвет кадра в линейном пространстве. Почти чёрные и белые пиксели
 * отбрасываются: иначе тёмные поля вокруг видео дают «серый» акцент.
 */
export function averageFrameColor(
  data: Uint8ClampedArray | Uint8Array,
  minLuminance = 0.02,
  maxLuminance = 0.95,
): Rgb | null {
  let r = 0;
  let g = 0;
  let b = 0;
  let weight = 0;
  const pixels = Math.floor(data.length / 4);
  for (let index = 0; index < pixels; index += 1) {
    const offset = index * 4;
    if ((data[offset + 3] ?? 255) < 24) {
      continue;
    }
    const red = data[offset] ?? 0;
    const green = data[offset + 1] ?? 0;
    const blue = data[offset + 2] ?? 0;
    const lr = srgbToLinear(red);
    const lg = srgbToLinear(green);
    const lb = srgbToLinear(blue);
    const luminance = 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
    if (luminance < minLuminance || luminance > maxLuminance) {
      continue;
    }
    r += lr;
    g += lg;
    b += lb;
    weight += 1;
  }
  if (weight === 0) {
    return null;
  }
  return {
    r: linearToSrgb(r / weight),
    g: linearToSrgb(g / weight),
    b: linearToSrgb(b / weight),
  };
}

/** Quadrants retain the colour layout while ignoring letterboxing and subtitles. */
export function framePalette(data: Uint8ClampedArray | Uint8Array, width: number, height: number): Rgb[] {
  const fallback = averageFrameColor(data);
  if (!fallback) return [];
  return [0, 1, 2, 3].map((quadrant) => {
    const pixels: number[] = [];
    const left = quadrant % 2 === 0 ? 0 : Math.floor(width / 2);
    const right = quadrant % 2 === 0 ? Math.floor(width / 2) : width;
    const top = quadrant < 2 ? 0 : Math.floor(height / 2);
    const bottom = quadrant < 2 ? Math.floor(height / 2) : height;
    for (let y = top; y < bottom; y++) {
      for (let x = left; x < right; x++) {
        const offset = (y * width + x) * 4;
        pixels.push(...data.subarray(offset, offset + 4));
      }
    }
    return averageFrameColor(new Uint8Array(pixels)) ?? fallback;
  });
}

export type FrameSample = { rgb: Rgb | null; tainted: boolean; colors?: Rgb[] };

/** Кадр из локального `<video>` (режимы B/C): canvas не tainted для blob/asset. */
export function sampleVideoFrame(
  video: HTMLVideoElement,
  canvas?: HTMLCanvasElement,
): FrameSample {
  if (!video.videoWidth || !video.videoHeight) {
    return { rgb: null, tainted: false };
  }
  const surface = canvas ?? document.createElement('canvas');
  if (surface.width !== 16) surface.width = 16;
  if (surface.height !== 16) surface.height = 16;
  const context = surface.getContext('2d', { willReadFrequently: true });
  if (!context) {
    return { rgb: null, tainted: false };
  }
  try {
    context.drawImage(video, 0, 0, 16, 16);
    const frame = context.getImageData(0, 0, 16, 16);
    return { rgb: averageFrameColor(frame.data), colors: framePalette(frame.data, 16, 16), tainted: false };
  } catch {
    return { rgb: null, tainted: true };
  }
}

/**
 * Разбор события `frame` из site-hook: `{rgb:{r,g,b}|null, w, h}`.
 * `rgb:null` сохраняет последнюю палитру; Android может прислать своё превью.
 */
export function accentFromSiteFrame(data: unknown): FrameSample {
  if (typeof data !== 'object' || data === null) {
    return { rgb: null, tainted: false };
  }
  const record = data as Record<string, unknown>;
  const rgb = record.rgb;
  if (rgb === null) {
    return { rgb: null, tainted: true };
  }
  if (typeof rgb !== 'object' || rgb === null) {
    return { rgb: null, tainted: false };
  }
  const value = rgb as Record<string, unknown>;
  const r = typeof value.r === 'number' ? value.r : Number.NaN;
  const g = typeof value.g === 'number' ? value.g : Number.NaN;
  const b = typeof value.b === 'number' ? value.b : Number.NaN;
  if (![r, g, b].every((channel) => Number.isFinite(channel) && channel >= 0 && channel <= 255)) {
    return { rgb: null, tainted: false };
  }
  const colors = Array.isArray(record.colors) && record.colors.length === 4
    ? record.colors.map((color) => accentFromSiteFrame({ rgb: color }).rgb)
    : null;
  return {
    rgb: { r, g, b }, tainted: false,
    ...(colors?.every((color): color is Rgb => color !== null) ? { colors } : {}),
  };
}

export interface AccentControllerOptions {
  apply?: (accent: AccentColor) => void;
  now?: () => number;
  /** Интервал между применениями: 1.5 с в обычном режиме, 2 с в PiP. */
  intervalMs?: number;
}

/**
 * Контроллер акцента: принимает кадры, сглаживает и решает, когда менять тему.
 * Ничего не знает про DOM, кроме `apply`-колбэка, поэтому тестируется в Node.
 */
export class AccentController {
  private readonly apply: (accent: AccentColor) => void;
  private readonly now: () => number;
  private intervalMs: number;

  private enabled = true;
  private pip = false;
  private current: AccentColor = FALLBACK_ACCENT;
  private lastAppliedAt = 0;
  private appliedFallback = false;

  constructor(options: AccentControllerOptions = {}) {
    this.apply = options.apply ?? (() => undefined);
    this.now = options.now ?? (() => Date.now());
    this.intervalMs = options.intervalMs ?? ACCENT_SAMPLE_MS;
  }

  get currentAccent(): AccentColor {
    return this.current;
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) {
      return;
    }
    this.enabled = enabled;
    if (!enabled) {
      this.applyFallback(true);
    } else {
      this.lastAppliedAt = 0;
      this.appliedFallback = false;
    }
  }

  setPip(pip: boolean): void {
    this.pip = pip;
    this.intervalMs = pip ? ACCENT_SAMPLE_PIP_MS : ACCENT_SAMPLE_MS;
  }

  get inPip(): boolean {
    return this.pip;
  }

  canSample(now = this.now()): boolean {
    return this.enabled && (this.lastAppliedAt === 0 || now - this.lastAppliedAt >= this.intervalMs);
  }

  /** Missing frames keep the current palette until an explicit reset. */
  push(rgb: Rgb | null, now = this.now(), colors?: Rgb[], immediate = false): void {
    if (!this.enabled) {
      return;
    }
    if (!rgb) {
      // A pause, black frame or temporarily unreadable canvas keeps the last palette.
      return;
    }
    if (!immediate && !this.canSample(now)) {
      return;
    }
    const corrected = correctAccent(rgb);
    if (
      this.current.hex !== FALLBACK_ACCENT.hex &&
      deltaE(corrected.rgb, this.current.rgb) < ACCENT_DEADBAND &&
      (!colors || colors.every((color, index) =>
        deltaE(color, this.current.palette?.[index] ?? this.current.rgb) < ACCENT_DEADBAND))
    ) {
      this.lastAppliedAt = now;
      return;
    }
    // EMA: тема не «прыгает» между соседними кадрами.
    const blended = blendAccent(this.current, corrected, ACCENT_EMA_ALPHA);
    if (colors?.length === 4) {
      blended.palette = colors.map((color, index) => {
        const previous = this.current.palette?.[index];
        if (!previous) return color;
        return {
          r: previous.r + (color.r - previous.r) * ACCENT_EMA_ALPHA,
          g: previous.g + (color.g - previous.g) * ACCENT_EMA_ALPHA,
          b: previous.b + (color.b - previous.b) * ACCENT_EMA_ALPHA,
        };
      });
    }
    this.current = blended;
    this.lastAppliedAt = now;
    this.appliedFallback = false;
    this.apply(blended);
  }

  /** Явный фоллбэк: выключенный акцент или уход из комнаты. */
  applyFallback(force = false): void {
    if (!force && this.appliedFallback) {
      return;
    }
    this.appliedFallback = true;
    if (this.current.hex === FALLBACK_ACCENT.hex && !this.current.palette) {
      return;
    }
    this.current = FALLBACK_ACCENT;
    this.apply(FALLBACK_ACCENT);
  }

  reset(): void {
    this.current = FALLBACK_ACCENT;
    this.lastAppliedAt = 0;
    this.appliedFallback = false;
    this.apply(FALLBACK_ACCENT);
  }
}

function blendAccent(from: AccentColor, to: AccentColor, alpha: number): AccentColor {
  const a = clamp(alpha, 0, 1);
  const lch: Lch = {
    l: from.lch.l + (to.lch.l - from.lch.l) * a,
    c: from.lch.c + (to.lch.c - from.lch.c) * a,
    h: blendHue(from.lch.h, to.lch.h, a),
  };
  const rgb = oklchToRgb(lch);
  return { hex: rgbToHex(rgb), rgb, lch };
}

/** Кратчайшая дуга между оттенками: 350° → 10° не должно идти через 180°. */
function blendHue(from: number, to: number, alpha: number): number {
  let delta = ((to - from + 540) % 360) - 180;
  if (Number.isNaN(delta)) {
    delta = 0;
  }
  return (from + delta * alpha + 360) % 360;
}

function backgroundTone(base: Rgb, color: Rgb, weight: number): string {
  return rgbToHex({
    r: base.r + (color.r - base.r) * weight,
    g: base.g + (color.g - base.g) * weight,
    b: base.b + (color.b - base.b) * weight,
  });
}

/** Общие точки градиента, из которых CSS выводит оттенки фона и панелей. */
export function accentCssVariables(accent: AccentColor): Record<string, string> {
  if (accent.hex === ACCENT_FALLBACK && !accent.palette) return {
    '--hw-ambient-start': '#1a3330', '--hw-ambient-end': '#091216',
    '--hw-ambient-glow': '#1a3330', '--hw-ambient-bloom': '#091216',
    '--hw-action-color': ACCENT_FALLBACK,
  };
  const colors = accent.palette ?? [accent.rgb, accent.rgb, accent.rgb, accent.rgb];
  // Pick a chromatic region when complementary regions average to grey.
  // A grey frame keeps a neutral accent rather than introducing mint into the scene.
  const dominant = colors.reduce((best, color) =>
    rgbToOklch(color).c > rgbToOklch(best).c ? color : best, colors[0]!);
  const source = rgbToOklch(dominant);
  const actionAt = (lightness: number): Rgb => {
    let chroma = Math.min(source.c, 0.13);
    let candidate = oklchToRgb({ l: lightness, c: chroma, h: source.h });
    // Clipping a saturated bright colour shifts its hue. Reduce chroma instead.
    while (chroma > 0.005) {
      const rendered = rgbToOklch(candidate);
      const hueShift = Math.abs(((rendered.h - source.h + 540) % 360) - 180);
      if (hueShift < 1.5 && Math.abs(rendered.l - lightness) < 0.01) break;
      chroma *= 0.85;
      candidate = oklchToRgb({ l: lightness, c: chroma, h: source.h });
    }
    return candidate;
  };
  let lightness = clamp(source.l, 0.78, 0.86);
  let action = actionAt(lightness);
  // Bound contrast against every possible background point and dark button label.
  const brightestBackground = { r: 77, g: 80, b: 84 };
  const buttonInk = { r: 8, g: 16, b: 23 };
  while ((contrastRatio(action, brightestBackground) < ACCENT_MIN_CONTRAST ||
    contrastRatio(action, buttonInk) < ACCENT_MIN_CONTRAST) && lightness <= 0.96) {
    lightness += 0.02;
    action = actionAt(lightness);
  }
  return {
    '--hw-ambient-start': backgroundTone({ r: 8, g: 12, b: 18 }, colors[0]!, 0.28),
    '--hw-ambient-end': backgroundTone({ r: 4, g: 8, b: 14 }, colors[3]!, 0.07),
    '--hw-ambient-glow': backgroundTone({ r: 8, g: 12, b: 18 }, colors[1]!, 0.28),
    '--hw-ambient-bloom': backgroundTone({ r: 8, g: 12, b: 18 }, colors[2]!, 0.28),
    '--hw-action-color': rgbToHex(action),
  };
}

/** Применить палитру поверхностей и элементов управления к документу. */
export function applyAccentToDocument(accent: AccentColor): void {
  if (typeof document === 'undefined') {
    return;
  }
  const style = document.documentElement.style;
  document.documentElement.dataset.hwAmbientFrame = String(
    accent.hex !== ACCENT_FALLBACK || Boolean(accent.palette));
  for (const [key, value] of Object.entries(accentCssVariables(accent))) {
    style.setProperty(key, value);
  }
}
