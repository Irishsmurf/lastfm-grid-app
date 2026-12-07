import { redis } from '@/lib/redis';
import {
  isRedisCacheCircuitOpen,
  recordRedisCacheFailure,
  recordRedisCacheSuccess,
} from '@/lib/redisCircuit';
import {
  albumSpotifyKey,
  getOwnRecordValue,
  isValidSpotifyUrl,
} from '@/lib/validation';
import { logger } from '@/utils/logger';
import { SPOTIFY_LINK_TTL, SPOTIFY_NOT_FOUND_TTL } from '@/lib/config';
import type { MinimizedAlbum } from '@/lib/minimizedLastfmService';

const CTX = 'SpotifyService';
const SPOTIFY_ACCESS_TOKEN_REDIS_KEY = 'spotify:accessToken';

/** Redis placeholder for "Spotify has no match", shared with the cache layer. */
export const SPOTIFY_NOT_FOUND_PLACEHOLDER = 'SPOTIFY_NOT_FOUND';

/**
 * The single source of truth for the per-album cache key.
 *
 * Both GET /api/spotify-link and the batch resolver below must produce byte-identical
 * keys — if they drift, the two paths silently stop sharing cache entries and Spotify
 * quota consumption doubles without anything visibly breaking.
 */
export function spotifyLinkCacheKey(
  artistName: string,
  albumName: string
): string {
  return `spotify:link:${encodeURIComponent(artistName)}:${encodeURIComponent(albumName)}`;
}

/** Timeouts, so a hung Spotify socket can't hold a request open indefinitely. */
const SPOTIFY_TOKEN_TIMEOUT_MS = 3000;
const SPOTIFY_SEARCH_TIMEOUT_MS = 3000;
const SPOTIFY_FAILURE_COOLDOWN_MS = 15_000;

/**
 * Process-local token cache, in front of the Redis copy.
 *
 * Redis remains the cross-instance layer; this just avoids paying a Redis GET for
 * the token on every single album lookup within a warm instance.
 */
const globalForToken = globalThis as unknown as {
  __spotifyToken?: { value: string; expiresAt: number };
  __spotifyTokenInFlight?: Promise<string> | null;
  __spotifyFailureUntil?: number;
  __spotifyMissingCredsLogged?: boolean;
};

export function resetSpotifyTokenCacheForTesting(): void {
  globalForToken.__spotifyToken = undefined;
  globalForToken.__spotifyTokenInFlight = null;
  globalForToken.__spotifyFailureUntil = undefined;
  globalForToken.__spotifyMissingCredsLogged = undefined;
}

function hasSpotifyCredentials(): boolean {
  return Boolean(
    process.env.SPOTIFY_CLIENT_ID?.trim() &&
      process.env.SPOTIFY_CLIENT_SECRET?.trim()
  );
}

function parseRetryAfterMs(res: Response, fallbackMs: number): number {
  const raw = res.headers?.get?.('retry-after');
  if (!raw) return fallbackMs;
  const sec = Number(raw);
  if (!Number.isFinite(sec) || sec <= 0) return fallbackMs;
  return Math.min(Math.max(Math.ceil(sec * 1000), 1000), 120_000);
}

async function refreshSpotifyToken(): Promise<string> {
  const clientId = process.env.SPOTIFY_CLIENT_ID?.trim();
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    if (!globalForToken.__spotifyMissingCredsLogged) {
      globalForToken.__spotifyMissingCredsLogged = true;
      logger.warn(
        CTX,
        'Spotify client ID or secret not configured in environment variables'
      );
    }
    throw new Error(
      'Spotify client ID or secret not configured in environment variables'
    );
  }
  const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString(
    'base64'
  );
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${credentials}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(SPOTIFY_TOKEN_TIMEOUT_MS),
  });
  if (!res.ok) {
    const cooldownMs =
      res.status === 429
        ? parseRetryAfterMs(res, SPOTIFY_FAILURE_COOLDOWN_MS)
        : SPOTIFY_FAILURE_COOLDOWN_MS;
    await res.body?.cancel?.().catch(() => {});
    globalForToken.__spotifyFailureUntil = Date.now() + cooldownMs;
    throw new Error(`Spotify token request failed: ${res.status}`);
  }
  const data = await res.json();
  const accessToken = data?.access_token;
  const expiresIn = data?.expires_in;
  if (typeof accessToken !== 'string' || typeof expiresIn !== 'number') {
    globalForToken.__spotifyFailureUntil =
      Date.now() + SPOTIFY_FAILURE_COOLDOWN_MS;
    throw new Error('Invalid token response structure from Spotify');
  }
  const ttl = Math.max(expiresIn - 300, 60);
  const expiresAt = Date.now() + Math.max(ttl - 60, 30) * 1000;

  // Memoised slightly shorter than the Redis TTL so this copy never outlives it.
  // Populated before writing to Redis so a Redis outage still keeps the token warm in memory.
  globalForToken.__spotifyToken = {
    value: accessToken,
    expiresAt,
  };
  globalForToken.__spotifyFailureUntil = undefined;

  if (!isRedisCacheCircuitOpen()) {
    try {
      await redis.setex(
        SPOTIFY_ACCESS_TOKEN_REDIS_KEY,
        ttl,
        JSON.stringify({ accessToken, expiresAt })
      );
      recordRedisCacheSuccess();
      logger.info(CTX, 'Spotify access token refreshed and stored in Redis.');
    } catch (error) {
      recordRedisCacheFailure();
      logger.warn(
        CTX,
        `Failed to store Spotify access token in Redis: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  return accessToken;
}

async function getAccessToken(opts?: {
  forceRefresh?: boolean;
}): Promise<string> {
  if (!opts?.forceRefresh) {
    const memo = globalForToken.__spotifyToken;
    if (memo && memo.expiresAt > Date.now()) {
      return memo.value;
    }
  }

  if (
    globalForToken.__spotifyFailureUntil &&
    Date.now() < globalForToken.__spotifyFailureUntil
  ) {
    throw new Error('Spotify token requests temporarily cooled down');
  }

  // Single-flight wraps both the Redis check and refresh so concurrent workers
  // never stampede Redis or accounts.spotify.com.
  if (globalForToken.__spotifyTokenInFlight) {
    return globalForToken.__spotifyTokenInFlight;
  }

  const acquire = (async (): Promise<string> => {
    if (!opts?.forceRefresh && !isRedisCacheCircuitOpen()) {
      try {
        const cachedRaw = await redis.get(SPOTIFY_ACCESS_TOKEN_REDIS_KEY);
        recordRedisCacheSuccess();
        if (cachedRaw) {
          let token = cachedRaw;
          let expiresAt = Date.now() + 60_000;
          if (cachedRaw.startsWith('{')) {
            try {
              const parsed = JSON.parse(cachedRaw);
              if (typeof parsed?.accessToken === 'string') {
                token = parsed.accessToken;
                if (
                  typeof parsed.expiresAt === 'number' &&
                  parsed.expiresAt > Date.now()
                ) {
                  expiresAt = parsed.expiresAt;
                }
              }
            } catch {
              // Fall back to treating value as raw token string.
            }
          }
          globalForToken.__spotifyToken = {
            value: token,
            expiresAt: Math.min(expiresAt, Date.now() + 3_000_000),
          };
          logger.info(CTX, 'Spotify access token retrieved from Redis.');
          return token;
        }
      } catch (error) {
        recordRedisCacheFailure();
        logger.warn(
          CTX,
          `Failed to read Spotify access token from Redis: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    logger.info(
      CTX,
      'Spotify access token not found in Redis or expired, refreshing...'
    );
    return refreshSpotifyToken();
  })().finally(() => {
    globalForToken.__spotifyTokenInFlight = null;
  });

  globalForToken.__spotifyTokenInFlight = acquire;
  return acquire;
}

async function invalidateCachedAccessToken(): Promise<void> {
  globalForToken.__spotifyToken = undefined;
  if (!isRedisCacheCircuitOpen() && typeof redis.del === 'function') {
    try {
      await redis.del(SPOTIFY_ACCESS_TOKEN_REDIS_KEY);
      recordRedisCacheSuccess();
    } catch {
      recordRedisCacheFailure();
    }
  }
}

export interface SpotifySearchResult {
  spotifyUrl: string | null;
  /**
   * True when the lookup failed rather than genuinely finding nothing.
   *
   * Callers must not negative-cache these. Both null cases look identical to a
   * caller otherwise, and with a 24h not-found TTL a momentary Spotify outage
   * would blank those links for a full day.
   */
  transient?: boolean;
  abortBatch?: boolean;
}

export async function searchAlbum(
  albumName: string,
  artistName: string,
  opts?: { signal?: AbortSignal }
): Promise<SpotifySearchResult> {
  if (!hasSpotifyCredentials()) {
    if (!globalForToken.__spotifyMissingCredsLogged) {
      globalForToken.__spotifyMissingCredsLogged = true;
      logger.warn(
        CTX,
        'Spotify credentials not configured; skipping Spotify link lookup.'
      );
    }
    return { spotifyUrl: null, transient: true, abortBatch: true };
  }

  if (
    globalForToken.__spotifyFailureUntil &&
    Date.now() < globalForToken.__spotifyFailureUntil
  ) {
    return { spotifyUrl: null, transient: true, abortBatch: true };
  }

  if (opts?.signal?.aborted) {
    return { spotifyUrl: null, transient: true };
  }

  logger.info(
    CTX,
    `Searching for album on Spotify: ${albumName} by ${artistName}`
  );

  const query = encodeURIComponent(`album:${albumName} artist:${artistName}`);
  const searchUrl = `https://api.spotify.com/v1/search?q=${query}&type=album&limit=1`;

  try {
    let token = await getAccessToken();

    for (let attempt = 0; attempt < 2; attempt++) {
      if (opts?.signal?.aborted) {
        return { spotifyUrl: null, transient: true };
      }

      const signal = opts?.signal
        ? AbortSignal.any([
            opts.signal,
            AbortSignal.timeout(SPOTIFY_SEARCH_TIMEOUT_MS),
          ])
        : AbortSignal.timeout(SPOTIFY_SEARCH_TIMEOUT_MS);

      const res = await fetch(searchUrl, {
        headers: { Authorization: `Bearer ${token}` },
        signal,
      });

      if (res.status === 401 && attempt === 0) {
        await res.body?.cancel?.().catch(() => {});
        logger.warn(
          CTX,
          'Spotify returned 401; invalidating token and retrying once.'
        );
        await invalidateCachedAccessToken();
        token = await getAccessToken({ forceRefresh: true });
        continue;
      }

      if (res.status === 429) {
        const retryAfterMs = parseRetryAfterMs(
          res,
          SPOTIFY_FAILURE_COOLDOWN_MS
        );
        await res.body?.cancel?.().catch(() => {});
        globalForToken.__spotifyFailureUntil = Date.now() + retryAfterMs;
        logger.warn(
          CTX,
          `Spotify search rate-limited (429); cooling down for ${retryAfterMs}ms`
        );
        return { spotifyUrl: null, transient: true, abortBatch: true };
      }

      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        logger.error(CTX, `Spotify search request failed: ${res.status}`);
        return { spotifyUrl: null, transient: true };
      }

      const data = await res.json();
      const rawUrl = data.albums?.items?.[0]?.external_urls?.spotify;
      if (isValidSpotifyUrl(rawUrl)) {
        logger.info(
          CTX,
          `Found Spotify URL for ${albumName} by ${artistName}: ${rawUrl}`
        );
        return { spotifyUrl: rawUrl };
      }
      logger.info(
        CTX,
        `No Spotify URL found for ${albumName} by ${artistName}`
      );
      return { spotifyUrl: null };
    }

    return { spotifyUrl: null, transient: true };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : error;
    logger.error(CTX, `Error searching for album on Spotify: ${errorMessage}`);
    // Timeouts, network faults and token failures all land here — none of them
    // mean "this album isn't on Spotify".
    return { spotifyUrl: null, transient: true };
  }
}

/**
 * Result of a batch link resolution.
 *
 * `links` is keyed by `albumSpotifyKey(album)` (`album.mbid` when present, or a
 * normalized `unmapped:...` key otherwise). A `null` value means "resolved, no
 * Spotify match"; an absent key means "not resolved yet" — the client should fall
 * back to GET /api/spotify-link for those rather than rendering them as unavailable.
 */
export interface ResolvedSpotifyLinks {
  links: Record<string, string | null>;
  /** False when the deadline elapsed or transient errors left albums unresolved. */
  complete: boolean;
}

/** Bounded fan-out, so a 25-album grid can't open 25 sockets to Spotify at once. */
const SEARCH_CONCURRENCY = 5;

/**
 * Resolves Spotify links for a whole grid server-side.
 *
 * This exists to remove a full round-trip stage from the client: the browser used to
 * wait for /api/albums, render, and only then fire one /api/spotify-link request per
 * album. The server already has the album list and a warm token, so it can answer in
 * the same response.
 *
 * Cached links come back in a single MGET rather than N round trips. Anything still
 * missing is searched under a deadline — a cold Spotify slows the response by at most
 * `deadlineMs`, after which whatever resolved is returned and the rest is left to the
 * client's per-album fallback.
 */
export async function resolveSpotifyLinks(
  albums: MinimizedAlbum[],
  opts: { deadlineMs?: number } = {}
): Promise<ResolvedSpotifyLinks> {
  const { deadlineMs = 700 } = opts;
  const links: Record<string, string | null> = {};

  const candidates = albums
    .filter(
      (album) =>
        Boolean(album?.name?.trim()) && Boolean(album?.artist?.name?.trim())
    )
    .map((album) => ({
      album,
      linkKey: albumSpotifyKey(album),
      redisKey: spotifyLinkCacheKey(album.artist.name, album.name),
    }));

  if (candidates.length === 0) return { links, complete: true };

  const keys = candidates.map((c) => c.redisKey);

  let cached: (string | null)[] = [];
  if (isRedisCacheCircuitOpen()) {
    cached = keys.map(() => null);
  } else {
    try {
      cached = await redis.mget(...keys);
      recordRedisCacheSuccess();
    } catch (error) {
      recordRedisCacheFailure();
      // A cache read failure shouldn't fail the grid — fall through and treat
      // everything as a miss.
      logger.warn(
        CTX,
        `Batch link cache read failed: ${error instanceof Error ? error.message : String(error)}`
      );
      cached = keys.map(() => null);
    }
  }

  const misses: { album: MinimizedAlbum; linkKey: string; key: string }[] = [];

  candidates.forEach(({ album, linkKey, redisKey }, i) => {
    const value = cached[i];
    if (value === SPOTIFY_NOT_FOUND_PLACEHOLDER) {
      links[linkKey] = null;
      return;
    }
    if (value) {
      try {
        const parsed = JSON.parse(value);
        if (parsed?.spotifyUrl === null) {
          links[linkKey] = null;
          return;
        }
        if (isValidSpotifyUrl(parsed?.spotifyUrl)) {
          links[linkKey] = parsed.spotifyUrl;
          return;
        }
      } catch {
        // Corrupt entry — treat as a miss and let it be rewritten.
      }
    }
    misses.push({ album, linkKey, key: redisKey });
  });

  if (misses.length === 0) return { links, complete: true };

  if (
    deadlineMs <= 0 ||
    !hasSpotifyCredentials() ||
    (globalForToken.__spotifyFailureUntil &&
      Date.now() < globalForToken.__spotifyFailureUntil)
  ) {
    return { links, complete: false };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), deadlineMs);
  let index = 0;
  let stopBatch = false;

  const worker = async () => {
    while (index < misses.length) {
      if (stopBatch || controller.signal.aborted) {
        return;
      }
      const { album, linkKey, key } = misses[index++];
      try {
        const { spotifyUrl, transient, abortBatch } = await searchAlbum(
          album.name,
          album.artist.name,
          { signal: controller.signal }
        );
        if (abortBatch) {
          stopBatch = true;
        }
        if (transient) {
          // Leave absent from `links` so `complete` stays false and the client
          // can retry via /api/spotify-link rather than caching "no match".
          continue;
        }
        links[linkKey] = spotifyUrl;

        // Write through with the same TTLs the single-album route uses.
        if (!isRedisCacheCircuitOpen()) {
          try {
            if (spotifyUrl) {
              await redis.setex(
                key,
                SPOTIFY_LINK_TTL,
                JSON.stringify({ spotifyUrl })
              );
            } else {
              await redis.setex(
                key,
                SPOTIFY_NOT_FOUND_TTL,
                SPOTIFY_NOT_FOUND_PLACEHOLDER
              );
            }
            recordRedisCacheSuccess();
          } catch (cacheError) {
            recordRedisCacheFailure();
            logger.warn(
              CTX,
              `Link cache write failed for ${album.name}: ${cacheError instanceof Error ? cacheError.message : String(cacheError)}`
            );
          }
        }
      } catch (error) {
        // Deliberately not cached: a transient Spotify or Redis failure must not
        // be written as "no match", or a blip would blank these links for a day.
        logger.warn(
          CTX,
          `Link resolution failed for ${album.name}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  };

  try {
    await Promise.all(
      Array.from(
        { length: Math.min(SEARCH_CONCURRENCY, misses.length) },
        worker
      )
    );
  } finally {
    clearTimeout(timeoutId);
  }

  const complete =
    !stopBatch &&
    !controller.signal.aborted &&
    candidates.every(
      ({ linkKey }) => getOwnRecordValue(links, linkKey) !== undefined
    );
  return { links, complete };
}
