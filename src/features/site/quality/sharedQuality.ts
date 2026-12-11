import type { SiteQualityPreference } from '../../../net/protocol';
import type { QualityOption } from './qualityState';

export function qualityPreference(option: QualityOption): SiteQualityPreference | null {
  if (option.id === 'auto') return 'auto';
  if (option.id === 'highres') return 'max';
  const match = /^(\d{2,5})p(?:\b|$)/.exec(option.label);
  const height = match ? Number(match[1]) : 0;
  return height > 0 && height <= 16384 ? height : null;
}

export function matchSharedQuality(options: QualityOption[], preference: SiteQualityPreference): QualityOption | undefined {
  if (preference === 'max') {
    return options.find(({ id }) => id === 'highres') ?? options
      .filter((option) => typeof qualityPreference(option) === 'number')
      .sort((a, b) => Number(qualityPreference(b)) - Number(qualityPreference(a)))[0];
  }
  return options.find((option) => qualityPreference(option) === preference);
}
