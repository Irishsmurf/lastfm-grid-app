import { NextRequest, NextResponse } from 'next/server';
import {
  getTopReleaseGroups,
  transformListenBrainzResponse,
  ListenBrainzUserNotFoundError,
  ListenBrainzRateLimitError,
} from '@/lib/listenbrainzService';
import type { MinimizedAlbum } from '@/lib/minimizedLastfmService';
import { enrichMissingCoverArt } from '@/lib/discogsService';
import { handleCaching } from '@/lib/cache';
import { resolveSpotifyLinks } from '@/lib/spotifyService';
import { redis } from '@/lib/redis';
import {
  isRedisCacheCircuitOpen,
  recordRedisCacheFailure,
  recordRedisCacheSuccess,
} from '@/lib/redisCircuit';
import { sanitizeUsername } from '@/lib/validation';
import { logger } from '@/utils/logger';
import {
  albumsTtlSeconds,
  ALBUMS_NOT_FOUND_TTL,
  cacheHeaders,
  NO_STORE,
} from '@/lib/config';
import {
  apiRequestCounter,
  apiRequestDuration,
  lastfmAlbumCount,
} from '@/lib/metrics';

const CTX = 'AlbumsAPI';

const VALID_LIMITS = new Set(['9', '16', '25']);
const VALID_PERIODS = new Set([
  'overall',
  '7day',
  '1month',
  '3month',
  '6month',
  '12month',
]);
const USER_NOT_FOUND_TTL = 120;

export async function GET(req: NextRequest) {
  const end = apiRequestDuration.startTimer({
    method: 'GET',
    route: '/api/albums',
  });

  const respond = (
    status: number,
    body: Record<string, unknown>,
    headers: Record<string, string> = NO_STORE
  ) => {
    apiRequestCounter.inc({
      method: 'GET',
      route: '/api/albums',
      status_code: status.toString(),
    });
    end();
    return NextResponse.json(body, { status, headers });
  };

  const { searchParams } = new URL(req.url);
  const rawUsername = searchParams.get('username');
  const period = searchParams.get('period');
  const limitParam = searchParams.get('limit');

  if (limitParam !== null && !VALID_LIMITS.has(limitParam)) {
    logger.warn(CTX, `Invalid limit: ${limitParam}`);
    return respond(400, { message: 'Invalid limit. Must be 9, 16, or 25.' });
  }
  const limit = limitParam !== null ? Number(limitParam) : 9;

  if (!rawUsername || !period) {
    logger.warn(CTX, 'Missing username or period in request');
    return respond(400, { message: 'Username and period are required' });
  }

  const usernameResult = sanitizeUsername(rawUsername);
  if (!usernameResult.ok) {
    logger.warn(CTX, `Invalid username: ${rawUsername}`);
    return respond(400, { message: usernameResult.message });
  }
  const username = usernameResult.username;

  if (!VALID_PERIODS.has(period)) {
    logger.warn(CTX, `Invalid period: ${period}`);
    return respond(400, { message: 'Invalid period.' });
  }

  logger.info(
    CTX,
    `Received request for username: ${username}, period: ${period}, limit: ${limit}`
  );

  const normalizedUsername = username.toLowerCase();
  const encodedUsername = encodeURIComponent(normalizedUsername);
  const encodedPeriod = encodeURIComponent(period);
  const cacheKey = `listenbrainz:albums:${encodedUsername}:${encodedPeriod}:${limit}:minimized`;
  const userNotFoundKey = `listenbrainz:user-not-found:${encodedUsername}`;

  const cacheExpirySeconds = albumsTtlSeconds(period);
  const notFoundCacheExpirySeconds = ALBUMS_NOT_FOUND_TTL;

  if (!isRedisCacheCircuitOpen()) {
    try {
      const userNotFoundCached = await redis.get(userNotFoundKey);
      recordRedisCacheSuccess();
      if (userNotFoundCached === '1') {
        logger.info(CTX, `Negative cache hit for unknown user: ${username}`);
        return respond(
          404,
          {
            message:
              'ListenBrainz user not found. Please check the username and try again.',
          },
          cacheHeaders({ cdn: 60, browser: 0 })
        );
      }
    } catch (error) {
      recordRedisCacheFailure();
      logger.warn(
        CTX,
        `User-not-found cache read failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  const isResultNotFound = (data: MinimizedAlbum[]): boolean => {
    return !data || data.length === 0;
  };

  const notFoundReturnValue: MinimizedAlbum[] = [];

  const fetchDataFunction = async (): Promise<MinimizedAlbum[]> => {
    logger.info(
      CTX,
      `Fetching fresh data from ListenBrainz for ${username}, period: ${period}`
    );
    const releaseGroups = await getTopReleaseGroups(username, period, limit);
    return transformListenBrainzResponse(releaseGroups);
  };

  try {
    const data = await handleCaching<MinimizedAlbum[]>({
      cacheKey,
      fetchDataFunction,
      cacheExpirySeconds,
      isNotFound: isResultNotFound,
      notFoundValue: notFoundReturnValue,
      notFoundCacheExpirySeconds,
    });

    const albums = data || [];
    lastfmAlbumCount.inc({ period }, albums.length);

    logger.info(
      CTX,
      `Successfully fetched ${albums.length} albums for username: ${username}, period: ${period}`
    );

    if (albums.length === 0) {
      return respond(
        200,
        { albums: [], spotify: {}, reason: 'stats_unavailable' },
        cacheHeaders({ cdn: ALBUMS_NOT_FOUND_TTL, browser: 0, swr: 120 })
      );
    }

    const [
      { albums: enrichedAlbums, complete: discogsComplete },
      { links, complete: spotifyComplete },
    ] = await Promise.all([
      enrichMissingCoverArt(albums),
      resolveSpotifyLinks(albums),
    ]);

    const allComplete = discogsComplete && spotifyComplete;
    const swr = Math.min(cacheExpirySeconds, 3600);

    return respond(
      200,
      { albums: enrichedAlbums, spotify: links },
      allComplete
        ? cacheHeaders({ cdn: cacheExpirySeconds, browser: 60, swr })
        : cacheHeaders({ cdn: 30, browser: 0, swr: 60 })
    );
  } catch (error) {
    if (error instanceof ListenBrainzUserNotFoundError) {
      if (!isRedisCacheCircuitOpen()) {
        try {
          await redis.setex(userNotFoundKey, USER_NOT_FOUND_TTL, '1');
          recordRedisCacheSuccess();
        } catch {
          recordRedisCacheFailure();
        }
      }
      logger.info(CTX, `ListenBrainz user not found: ${username}`);
      return respond(
        404,
        {
          message:
            'ListenBrainz user not found. Please check the username and try again.',
        },
        cacheHeaders({ cdn: 60, browser: 0 })
      );
    }

    if (error instanceof ListenBrainzRateLimitError) {
      logger.warn(
        CTX,
        `ListenBrainz rate limited for ${username}/${period} (retryAfter=${error.retryAfterSeconds}s)`
      );
      return respond(
        429,
        {
          message:
            'ListenBrainz is temporarily rate-limiting requests. Please try again shortly.',
        },
        { ...NO_STORE, 'Retry-After': String(error.retryAfterSeconds) }
      );
    }

    const detailedErrorMessage =
      error instanceof Error ? error.message : 'An unexpected error occurred';
    logger.error(
      CTX,
      `Error for ${username}/${period}: ${detailedErrorMessage}`
    );

    const responseMessage =
      process.env.NODE_ENV === 'production'
        ? 'An internal server error occurred.'
        : 'Error fetching albums';

    const errorDetail =
      process.env.NODE_ENV === 'production' ? undefined : detailedErrorMessage;

    return respond(500, { message: responseMessage, error: errorDetail });
  }
}
