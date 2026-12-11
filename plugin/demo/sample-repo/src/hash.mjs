import crypto from 'node:crypto';

export function normalizeUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  return parsed.toString();
}

export function makeCode(url, attempt = 0) {
  const input = attempt === 0 ? url : `${url}#${attempt}`;
  return crypto
    .createHash('sha256')
    .update(input)
    .digest('base64url')
    .slice(0, 7);
}
