/** Encode canonical stable release versions without Android versionCode collisions. */
export function androidVersionCode(version) {
  if (typeof version !== 'string' || !/^(0|[1-9]\d{0,5})\.(0|[1-9]\d?)\.(0|[1-9]\d?)$/.test(version)) return null;
  const [major, minor, patch] = version.split('.').map(Number);
  const code = major * 10_000 + minor * 100 + patch;
  return code > 0 && code <= 2_100_000_000 ? code : null;
}
