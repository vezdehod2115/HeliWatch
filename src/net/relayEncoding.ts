// Base64 inside NIP-44 plaintext. Keep this usable in WebViews without Uint8Array.toBase64.
export function encodeBase64(bytes: Uint8Array): string {
  let raw = '';
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw);
}

/** Check the encoded size before decoding untrusted input. */
export function decodeBase64(text: string, size: number): Uint8Array | null {
  if (text.length !== Math.ceil(size / 3) * 4) return null;
  try {
    const raw = atob(text);
    if (raw.length !== size) return null;
    return Uint8Array.from(raw, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}
