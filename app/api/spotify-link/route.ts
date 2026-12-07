import { NextRequest, NextResponse } from 'next/server';
import {
  searchAlbum,
  spotifyLinkCacheKey,
  SPOTIFY_NOT_FOUND_PLACEHOLDER,
} from '@/lib/spotifyService';
import { handleCaching } from '@/lib/cache';
import { logger } from '@/utils/logger';
import {
  SPOTIFY_LINK_TTL,
  SPOTIFY_NOT_FOUND_TTL,
  cacheHeaders,
  NO_STORE,
} from '@/lib/config';

const CTX = 'SpotifyLinkAPI';
const CONTROL_CHARS_REGEX = /[\x00-\x1f\x7f]/;
const MAX_PARAM_LENGTH = 200;

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const rawAlbumName = searchParams.get('albumName');
  const rawArtistName = searchParams.get('artistName');

  const albumName = rawAlbumName?.trim() ?? '';
  const artistName = rawArtistName?.trim() ?? '';

  if (!albumName || !artistName) {
    return NextResponse.json(
      {
        message: 'Missing required query parameters: albumName and artistName',
      },
      { status: 400, headers: NO_STORE }
    );
  }

  if (
    albumName.length > MAX_PARAM_LENGTH ||
    artistName.length > MAX_PARAM_LENGTH ||
    CONTROL_CHARS_REGEX.test(albumName) ||
    CONTROL_CHARS_REGEX.test(artistName)
  ) {
    return NextResponse.json(
      {
        message: 'Invalid query parameters: albumName or artistName.',
      },
      { status: 400, headers: NO_STORE }
    );
  }

  // Shared with the batch resolver in lib/spotifyService.ts so both paths hit the
  // same cache entries.
  const cacheKey = spotifyLinkCacheKey(artistName, albumName);

  const cacheExpirySeconds = SPOTIFY_LINK_TTL;
  const notFoundCacheExpirySeconds = SPOTIFY_NOT_FOUND_TTL;
  const notFoundRedisPlaceholder = SPOTIFY_NOT_FOUND_PLACEHOLDER;

  // A transient failure also has a null spotifyUrl, but must not be cached as
  // "no match" — that would blank the link for the full not-found TTL.
  const isResultNotFound = (
    data: { spotifyUrl: string | null; transient?: boolean } | null
  ): boolean => {
    return data?.spotifyUrl === null && !data?.transient;
  };

  const notFoundReturnValue = { spotifyUrl: null };

  const fetchDataFunction = async () => {
    logger.info(
      CTX,
      `Fetching fresh Spotify link for album: ${albumName}, artist: ${artistName}`
    );
    return searchAlbum(albumName, artistName);
  };

  try {
    const result = await handleCaching({
      cacheKey,
      fetchDataFunction,
      cacheExpirySeconds,
      isNotFound: isResultNotFound,
      notFoundValue: notFoundReturnValue,
      notFoundCacheExpirySeconds,
      notFoundRedisPlaceholder,
      isTransient: (data) => !!data?.transient,
    });

    if (result?.transient) {
      return NextResponse.json(result, { status: 200, headers: NO_STORE });
    }

    // The client expects a 200 OK even if spotifyUrl is null
    const found = result?.spotifyUrl != null;
    return NextResponse.json(result, {
      status: 200,
      headers: found
        ? cacheHeaders({
            cdn: SPOTIFY_LINK_TTL,
            browser: 86400,
            swr: 2592000,
          })
        : cacheHeaders({ cdn: 3600, browser: 0, swr: 3600 }),
    });
  } catch (error) {
    const detailedErrorMessage =
      error instanceof Error ? error.message : String(error);

    logger.error(
      CTX,
      `Error for ${artistName} - ${albumName}: ${detailedErrorMessage}`
    );

    if (process.env.NODE_ENV === 'production') {
      return NextResponse.json(
        { message: 'An internal server error occurred.' },
        { status: 500, headers: NO_STORE }
      );
    }

    return NextResponse.json(
      {
        message:
          'An error occurred while processing your request for a Spotify link.',
        error: detailedErrorMessage,
      },
      { status: 500, headers: NO_STORE }
    );
  }
}
