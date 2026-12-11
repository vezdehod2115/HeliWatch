import type { ComponentProps, CSSProperties } from 'react';

type RangeInputProps = Omit<ComponentProps<'input'>, 'type' | 'min' | 'max' | 'value' | 'defaultValue'> & {
  min: number;
  max: number;
  value: number;
};

/** Нативный ползунок с одинаковой дорожкой в плеере и настройках. */
export function RangeInput({ min, max, value, className = '', style, ...props }: RangeInputProps) {
  const progress = max > min && Number.isFinite(value)
    ? Math.max(0, Math.min(100, (value - min) / (max - min) * 100)) : 0;
  return <input {...props} type="range" min={min} max={max} value={value}
    className={`hw-range ${className}`.trim()}
    style={{ ...style, '--hw-range-progress': `${progress}%` } as CSSProperties} />;
}
