import { redis } from '@/lib/redis';
import {
  isRedisCacheCircuitOpen,
  recordRedisCacheFailure,
  recordRedisCacheSuccess,
} from '@/lib/redisCircuit';
import { isAllowedDiscogsImageUrl } from '@/lib/validation';
import { logger } from '@/utils/logger';
import { DISCOGS_COVER_TTL, DISCOGS_NOT_FOUND_TTL } from '@/lib/config';
import type { MinimizedAlbum } from '@/lib/minimizedLastfmService';

const CTX = 'DiscogsService';
const DISCOGS_TIMEOUT_MS = 1500;
const ENRICH_CONCURRENCY = 3;
const DEFAULT_COOLDOWN_MS = 30_000;
const AUTH_COOLDOWN_MS = 60_000;
const USER_AGENT = 'LastfmGridApp/1.0 (+https://lastfm.paddez.com)';

export const DISCOGS_NOT_FOUND_PLACEHOLDER = 'DISCOGS_NOT_FOUND';

const globalForDiscogs = globalThis as unknown as {
  __discogsCooldownUntil?: number;
};

export function resetDiscogsStateForTesting(): void {
  globalForDiscogs.__discogsCooldownUntil = undefined;
}

export function discogsCoverCacheKey(
  artistName: string,
  albumName: string
): string {
  return `discogs:cover:${encodeURIComponent(artistName.trim().toLowerCase())}:${encodeURIComponent(albumName.trim().toLowerCase())}`;
}

function normalizeSearchText(text: string): string {
  return text
    .replace(/[\u2010-\u2015]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2026/g, '...')
    .trim();
}

function extractTokens(text: string): string[] {
  const matches = normalizeSearchText(text)
    .replace(/\(\d+\)/g, ' ')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu);
  return matches ?? [];
}

function isPlausibleDiscogsMatch(
  resultTitle: unknown,
  artistName: string,
  albumName: string
): boolean {
  if (typeof resultTitle !== 'string' || !resultTitle.trim()) {
    return false;
  }
  const candidateTokens = new Set(extractTokens(resultTitle));
  if (candidateTokens.size === 0) {
    return false;
  }

  const rawAlbumTokens = extractTokens(albumName);
  const albumTokens = rawAlbumTokens.filter((t) => t.length >= 2);
  const effectiveAlbumTokens =
    albumTokens.length > 0 ? albumTokens : rawAlbumTokens;

  const artistTokens = extractTokens(artistName).filter((t) => t.length >= 2);

  if (effectiveAlbumTokens.length === 0) {
    return artistTokens.some((t) => candidateTokens.has(t));
  }

  const albumOverlap = effectiveAlbumTokens.filter((t) =>
    candidateTokens.has(t)
  ).length;
  const artistOverlap = artistTokens.filter((t) =>
    candidateTokens.has(t)
  ).length;

  return (
    albumOverlap >= Math.min(2, effectiveAlbumTokens.length) ||
    (albumOverlap >= 1 && artistOverlap >= 1)
  );
}

function parseRetryAfterMs(res: Response, fallbackMs: number): number {
  const raw = res.headers?.get?.('retry-after');
  if (!raw) return fallbackMs;
  const sec = Number(raw);
  if (!Number.isFinite(sec) || sec <= 0) return fallbackMs;
  return Math.min(Math.max(Math.ceil(sec * 1000), 1000), 120_000);
}

export interface DiscogsCoverResult {
  imageUrl: string | null;
  transient?: boolean;
  abortBatch?: boolean;
  retryAfterMs?: number;
}

/**
 * Searches Discogs for cover art, trying master releases first and falling back
 * to individual releases. Returns `transient: true` when an error/rate-limit
 * occurs so callers do not negative-cache temporary failures.
 */
export async function searchDiscogsCover(
  artistName: string,
  albumName: string,
  signal?: AbortSignal
): Promise<DiscogsCoverResult> {
  const trimmedArtist = artistName.trim();
  const trimmedAlbum = albumName.trim();
  if (!trimmedArtist || !trimmedAlbum) {
    return { imageUrl: null };
  }

  const token = process.env.DISCOGS_API_TOKEN?.trim();
  if (!token) {
    return { imageUrl: null, transient: true, abortBatch: true };
  }

  if (signal?.aborted) {
    return { imageUrl: null, transient: true };
  }

  const baseUrl = (
    process.env.DISCOGS_BASE_URL || 'https://api.discogs.com'
  ).replace(/\/+$/, '');

  let lowQuota = false;

  for (const type of ['master', 'release'] as const) {
    if (signal?.aborted) {
      return { imageUrl: null, transient: true };
    }

    try {
      const params = new URLSearchParams({
        artist: normalizeSearchText(trimmedArtist),
        release_title: normalizeSearchText(trimmedAlbum),
        type,
        per_page: '5',
      });
      const requestSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(DISCOGS_TIMEOUT_MS)])
        : AbortSignal.timeout(DISCOGS_TIMEOUT_MS);

      const res = await fetch(`${baseUrl}/database/search?${params}`, {
        headers: {
          Authorization: `Discogs token=${token}`,
          'User-Agent': USER_AGENT,
          Accept: 'application/json',
        },
        signal: requestSignal,
      });

      if (res.status === 429 || res.status === 401 || res.status === 403) {
        const retryAfterMs = parseRetryAfterMs(
          res,
          res.status === 429 ? DEFAULT_COOLDOWN_MS : AUTH_COOLDOWN_MS
        );
        await res.body?.cancel?.().catch(() => {});
        logger.warn(
          CTX,
          `Discogs search aborted (${res.status}) for ${trimmedArtist} - ${trimmedAlbum} (${type})`
        );
        return {
          imageUrl: null,
          transient: true,
          abortBatch: true,
          retryAfterMs,
        };
      }

      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        logger.warn(
          CTX,
          `Discogs search failed (${res.status}) for ${trimmedArtist} - ${trimmedAlbum} (${type})`
        );
        return { imageUrl: null, transient: true };
      }

      const remainingHeader = res.headers?.get?.(
        'x-discogs-ratelimit-remaining'
      );
      if (remainingHeader !== null && remainingHeader !== undefined) {
        const remaining = Number(remainingHeader);
        if (Number.isFinite(remaining) && remaining <= 1) {
          lowQuota = true;
        }
      }

      const data = await res.json();
      const results = Array.isArray(data?.results) ? data.results : [];
      const plausible = results.filter((r: { title?: unknown }) =>
        isPlausibleDiscogsMatch(r?.title, trimmedArtist, trimmedAlbum)
      );

      for (const candidate of plausible) {
        if (isAllowedDiscogsImageUrl(candidate?.cover_image)) {
          return {
            imageUrl: candidate.cover_image,
            ...(lowQuota
              ? { abortBatch: true, retryAfterMs: DEFAULT_COOLDOWN_MS }
              : {}),
          };
        }
      }
      for (const candidate of plausible) {
        if (isAllowedDiscogsImageUrl(candidate?.thumb)) {
          return {
            imageUrl: candidate.thumb,
            ...(lowQuota
              ? { abortBatch: true, retryAfterMs: DEFAULT_COOLDOWN_MS }
              : {}),
          };
        }
      }

      if (lowQuota) {
        return {
          imageUrl: null,
          transient: true,
          abortBatch: true,
          retryAfterMs: DEFAULT_COOLDOWN_MS,
        };
      }
    } catch (error) {
      logger.warn(
        CTX,
        `Discogs search error for ${trimmedArtist} - ${trimmedAlbum} (${type}): ${error instanceof Error ? error.message : String(error)}`
      );
      return { imageUrl: null, transient: true };
    }
  }

  return { imageUrl: null };
}

export interface EnrichedCoverArtResult {
  albums: MinimizedAlbum[];
  complete: boolean;
}

/**
 * Populates missing `imageUrl` entries using Discogs cover art with Redis
 * batch caching and bounded concurrency under a time budget. Never throws.
 */
export async function enrichMissingCoverArt(
  albums: MinimizedAlbum[],
  opts: { deadlineMs?: number } = {}
): Promise<EnrichedCoverArtResult> {
  const { deadlineMs = 2000 } = opts;

  const missingIndices = albums.reduce<number[]>((acc, album, i) => {
    if (!album.imageUrl && album.artist.name.trim() && album.name.trim()) {
      acc.push(i);
    }
    return acc;
  }, []);

  if (missingIndices.length === 0) {
    return { albums, complete: true };
  }

  const result = albums.map((album) => ({ ...album }));

  // Deduplicate identical (artist, album) lookups within the same grid.
  const keyToIndices = new Map<string, number[]>();
  const keySampleAlbum = new Map<string, MinimizedAlbum>();
  for (const idx of missingIndices) {
    const album = albums[idx];
    const key = discogsCoverCacheKey(album.artist.name, album.name);
    const list = keyToIndices.get(key);
    if (list) {
      list.push(idx);
    } else {
      keyToIndices.set(key, [idx]);
      keySampleAlbum.set(key, album);
    }
  }

  const keys = Array.from(keyToIndices.keys());
  let cached: (string | null)[];

  if (isRedisCacheCircuitOpen()) {
    cached = keys.map(() => null);
  } else {
    try {
      cached = await redis.mget(...keys);
      recordRedisCacheSuccess();
    } catch (error) {
      recordRedisCacheFailure();
      logger.warn(
        CTX,
        `Discogs cache read failed, continuing uncached: ${error instanceof Error ? error.message : String(error)}`
      );
      cached = keys.map(() => null);
    }
  }

  const misses: { key: string; indices: number[]; album: MinimizedAlbum }[] =
    [];

  keys.forEach((key, i) => {
    const value = cached[i];
    const indices = keyToIndices.get(key)!;
    if (value === DISCOGS_NOT_FOUND_PLACEHOLDER) {
      return;
    }
    if (value) {
      try {
        const parsed = JSON.parse(value);
        if (isAllowedDiscogsImageUrl(parsed?.imageUrl)) {
          for (const idx of indices) {
            result[idx].imageUrl = parsed.imageUrl;
          }
          return;
        }
      } catch {
        // Corrupt cache entry — fall through and treat as miss.
      }
    }
    misses.push({ key, indices, album: keySampleAlbum.get(key)! });
  });

  if (misses.length === 0) {
    return { albums: result, complete: true };
  }

  if (!process.env.DISCOGS_API_TOKEN?.trim()) {
    return { albums: result, complete: false };
  }

  const cooldownUntil = globalForDiscogs.__discogsCooldownUntil ?? 0;
  if (Date.now() < cooldownUntil) {
    return { albums: result, complete: false };
  }

  if (deadlineMs <= 0) {
    return { albums: result, complete: false };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), deadlineMs);
  let index = 0;
  let stopBatch = false;
  let hadIncomplete = false;

  const worker = async () => {
    while (index < misses.length) {
      if (stopBatch || controller.signal.aborted) {
        hadIncomplete = true;
        return;
      }
      const { key, indices, album } = misses[index++];
      try {
        const { imageUrl, transient, abortBatch, retryAfterMs } =
          await searchDiscogsCover(
            album.artist.name,
            album.name,
            controller.signal
          );

        if (abortBatch) {
          stopBatch = true;
          globalForDiscogs.__discogsCooldownUntil =
            Date.now() + (retryAfterMs ?? DEFAULT_COOLDOWN_MS);
        }

        if (imageUrl) {
          for (const idx of indices) {
            result[idx].imageUrl = imageUrl;
          }
          if (!isRedisCacheCircuitOpen()) {
            try {
              await redis.setex(
                key,
                DISCOGS_COVER_TTL,
                JSON.stringify({ imageUrl })
              );
              recordRedisCacheSuccess();
            } catch (cacheErr) {
              recordRedisCacheFailure();
              logger.warn(
                CTX,
                `Discogs cache write failed for ${key}: ${cacheErr instanceof Error ? cacheErr.message : String(cacheErr)}`
              );
            }
          }
        } else if (transient) {
          hadIncomplete = true;
        } else if (!isRedisCacheCircuitOpen()) {
          try {
            await redis.setex(
              key,
              DISCOGS_NOT_FOUND_TTL,
              DISCOGS_NOT_FOUND_PLACEHOLDER
            );
            recordRedisCacheSuccess();
          } catch (cacheErr) {
            recordRedisCacheFailure();
            logger.warn(
              CTX,
              `Discogs not-found cache write failed for ${key}: ${cacheErr instanceof Error ? cacheErr.message : String(cacheErr)}`
            );
          }
        }
      } catch (error) {
        hadIncomplete = true;
        logger.warn(
          CTX,
          `Unexpected Discogs enrichment failure for ${album.name}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  };

  try {
    await Promise.all(
      Array.from(
        { length: Math.min(ENRICH_CONCURRENCY, misses.length) },
        worker
      )
    );
  } finally {
    clearTimeout(timeoutId);
  }

  return {
    albums: result,
    complete: !hadIncomplete && !stopBatch && !controller.signal.aborted,
  };
}
