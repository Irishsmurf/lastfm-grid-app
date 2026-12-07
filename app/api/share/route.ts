import { NextRequest, NextResponse } from 'next/server';
import { nanoid } from 'nanoid';
import { redis } from '@/lib/redis';
import {
  isAllowedCoverImageUrl,
  isValidMbid,
  sanitizeUsername,
} from '@/lib/validation';
import { logger } from '@/utils/logger';
import { NO_STORE } from '@/lib/config';
import type { SharedGridData } from '@/lib/types';
import type { MinimizedAlbum } from '@/lib/minimizedLastfmService';
import { apiRequestCounter } from '@/lib/metrics';

const CTX = 'ShareAPI';

const VALID_PERIODS = new Set([
  'overall',
  '7day',
  '1month',
  '3month',
  '6month',
  '12month',
]);

/** Grids are at most 25 albums; anything larger is not a grid we produced. */
const MAX_ALBUMS = 25;
const MAX_BODY_BYTES = 32 * 1024;
const MAX_NAME_LENGTH = 200;
const RATE_LIMIT_WINDOW_SECONDS = 600;
const RATE_LIMIT_MAX_SHARES = 20;

function sanitizeAlbum(value: unknown): MinimizedAlbum | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;

  if (typeof raw.name !== 'string') return null;
  const name = raw.name.trim();
  if (!name || name.length > MAX_NAME_LENGTH) return null;

  if (typeof raw.artist !== 'object' || raw.artist === null) return null;
  const rawArtist = raw.artist as Record<string, unknown>;
  if (typeof rawArtist.name !== 'string') return null;
  const artistName = rawArtist.name.trim();
  if (!artistName || artistName.length > MAX_NAME_LENGTH) return null;

  let artistMbid = '';
  if (rawArtist.mbid !== undefined && rawArtist.mbid !== '') {
    if (!isValidMbid(rawArtist.mbid)) return null;
    artistMbid = rawArtist.mbid;
  }

  let imageUrl = '';
  if (raw.imageUrl !== undefined && raw.imageUrl !== '') {
    if (!isAllowedCoverImageUrl(raw.imageUrl)) return null;
    imageUrl = raw.imageUrl;
  }

  let mbid = '';
  if (raw.mbid !== undefined && raw.mbid !== '') {
    if (!isValidMbid(raw.mbid)) return null;
    mbid = raw.mbid;
  }

  let mbidType: 'release' | 'release-group' | undefined;
  if (raw.mbidType !== undefined) {
    if (raw.mbidType !== 'release' && raw.mbidType !== 'release-group') {
      return null;
    }
    mbidType = raw.mbidType;
  }

  if (
    typeof raw.playcount !== 'number' ||
    !Number.isInteger(raw.playcount) ||
    raw.playcount < 0
  ) {
    return null;
  }

  return {
    name,
    artist: { name: artistName, mbid: artistMbid },
    imageUrl,
    mbid,
    ...(mbidType ? { mbidType } : {}),
    playcount: raw.playcount,
  };
}

function getClientIp(req: NextRequest): string {
  const forwarded = req.headers?.get?.('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  const realIp = req.headers?.get?.('x-real-ip')?.trim();
  return realIp || 'unknown';
}

async function isRateLimited(req: NextRequest): Promise<boolean> {
  if (typeof redis.incr !== 'function') {
    return false;
  }
  const ip = getClientIp(req);
  if (ip === 'unknown') {
    return false;
  }
  const key = `ratelimit:share:${ip}`;
  try {
    const count = await redis.incr(key);
    if (count === 1 && typeof redis.expire === 'function') {
      await redis.expire(key, RATE_LIMIT_WINDOW_SECONDS);
    }
    return count > RATE_LIMIT_MAX_SHARES;
  } catch {
    // Fail open if rate-limit counter is temporarily unreachable.
    return false;
  }
}

/**
 * Creates a shareable snapshot of a grid.
 */
export async function POST(req: NextRequest) {
  const respond = (
    status: number,
    body: Record<string, unknown>,
    extraHeaders?: Record<string, string>
  ) => {
    apiRequestCounter.inc({
      method: 'POST',
      route: '/api/share',
      status_code: status.toString(),
    });
    return NextResponse.json(body, {
      status,
      headers: extraHeaders ? { ...NO_STORE, ...extraHeaders } : NO_STORE,
    });
  };

  if (await isRateLimited(req)) {
    return respond(
      429,
      { message: 'Too many share requests. Please try again later.' },
      { 'Retry-After': String(RATE_LIMIT_WINDOW_SECONDS) }
    );
  }

  const contentLengthHeader = req.headers?.get?.('content-length');
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      return respond(413, { message: 'Request payload is too large.' });
    }
  }

  let payload: unknown;
  try {
    if (typeof req.text === 'function') {
      const rawText = await req.text();
      if (Buffer.byteLength(rawText, 'utf8') > MAX_BODY_BYTES) {
        return respond(413, { message: 'Request payload is too large.' });
      }
      payload = JSON.parse(rawText);
    } else {
      payload = await req.json();
      if (
        payload !== undefined &&
        Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_BODY_BYTES
      ) {
        return respond(413, { message: 'Request payload is too large.' });
      }
    }
  } catch {
    return respond(400, { message: 'Invalid JSON body.' });
  }

  const {
    username: rawUsername,
    period,
    albums: rawAlbums,
  } = (payload ?? {}) as {
    username?: unknown;
    period?: unknown;
    albums?: unknown;
  };

  const usernameResult = sanitizeUsername(rawUsername);
  if (!usernameResult.ok) {
    return respond(400, { message: usernameResult.message });
  }
  const username = usernameResult.username;

  if (typeof period !== 'string' || !VALID_PERIODS.has(period)) {
    return respond(400, { message: 'Invalid period.' });
  }

  if (!Array.isArray(rawAlbums) || rawAlbums.length === 0) {
    return respond(400, { message: 'albums must be a non-empty array.' });
  }

  if (rawAlbums.length > MAX_ALBUMS) {
    return respond(400, {
      message: `albums must contain at most ${MAX_ALBUMS} entries.`,
    });
  }

  const albums: MinimizedAlbum[] = [];
  for (const item of rawAlbums) {
    const sanitized = sanitizeAlbum(item);
    if (!sanitized) {
      return respond(400, { message: 'albums contains malformed entries.' });
    }
    albums.push(sanitized);
  }

  const sharedId = nanoid();
  const sharedGridData: SharedGridData = {
    id: sharedId,
    username,
    period,
    albums,
    createdAt: new Date().toISOString(),
  };

  try {
    // Stored without an expiry so share links never break. This relies on the
    // Redis instance being durable for these keys — configure it for persistence
    // with a volatile-* eviction policy (or no eviction), so permanent share data
    // isn't silently evicted under memory pressure.
    await redis.set(`share:${sharedId}`, JSON.stringify(sharedGridData));
  } catch (redisError) {
    const detail =
      redisError instanceof Error ? redisError.message : String(redisError);
    logger.error(CTX, `Failed to save shared grid for ${username}: ${detail}`);
    return respond(503, {
      message: 'Failed to save share data. Please try again.',
      error: process.env.NODE_ENV === 'production' ? undefined : detail,
    });
  }

  logger.info(CTX, `Saved shared grid ${sharedId} for ${username}/${period}`);
  return respond(201, { sharedId });
}
