const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SHARE_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

const CONTROL_CHARS_REGEX = /[\x00-\x1f\x7f]/;

const ALLOWED_EXACT_COVER_HOSTS = new Set([
  'archive.org',
  'coverartarchive.org',
  'i.discogs.com',
  'i.scdn.co',
  'lastfm.freetls.fastly.net',
  'lastfm-img.freetls.fastly.net',
  'lastfm-img2.freetls.fastly.net',
]);

const ARCHIVE_SUBDOMAIN_REGEX = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.archive\.org$/i;

export function isValidMbid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

export function isValidShareId(value: unknown): value is string {
  return typeof value === 'string' && SHARE_ID_REGEX.test(value);
}

export function sanitizeUsername(
  raw: unknown
): { ok: true; username: string } | { ok: false; message: string } {
  if (typeof raw !== 'string') {
    return { ok: false, message: 'Username is required.' };
  }
  const username = raw.trim();
  if (!username) {
    return { ok: false, message: 'Username is required.' };
  }
  if (username.length < 2 || username.length > 50) {
    return {
      ok: false,
      message: 'Invalid username. Must be between 2 and 50 characters.',
    };
  }
  if (
    username === '.' ||
    username === '..' ||
    username.includes('/') ||
    username.includes('\\') ||
    CONTROL_CHARS_REGEX.test(username)
  ) {
    return { ok: false, message: 'Invalid username.' };
  }
  return { ok: true, username };
}

export function isAllowedCoverImageUrl(url: unknown): url is string {
  if (typeof url !== 'string' || url.length === 0 || url.length > 512) {
    return false;
  }
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.port !== ''
    ) {
      return false;
    }
    if (parsed.pathname.toLowerCase().includes('spacer.gif')) {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase();
    return (
      ALLOWED_EXACT_COVER_HOSTS.has(hostname) ||
      ARCHIVE_SUBDOMAIN_REGEX.test(hostname)
    );
  } catch {
    return false;
  }
}

export function isAllowedDiscogsImageUrl(url: unknown): url is string {
  if (!isAllowedCoverImageUrl(url)) {
    return false;
  }
  try {
    return new URL(url).hostname.toLowerCase() === 'i.discogs.com';
  } catch {
    return false;
  }
}

export function isValidSpotifyUrl(url: unknown): url is string {
  if (typeof url !== 'string' || url.length === 0 || url.length > 512) {
    return false;
  }
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname.toLowerCase() === 'open.spotify.com'
    );
  } catch {
    return false;
  }
}

export function albumSpotifyKey(album: {
  mbid?: string;
  name: string;
  artist: { name: string };
}): string {
  if (typeof album.mbid === 'string' && album.mbid.trim() !== '') {
    return album.mbid.trim();
  }
  return `unmapped:${album.artist.name.trim().toLowerCase()}::${album.name.trim().toLowerCase()}`;
}

export function getOwnRecordValue<T>(
  record: Record<string, T> | null | undefined,
  key: string
): T | undefined {
  if (!record || typeof record !== 'object') {
    return undefined;
  }
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}
