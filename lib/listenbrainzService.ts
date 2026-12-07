import { logger } from '@/utils/logger';
import { isValidMbid } from '@/lib/validation';
import type { MinimizedAlbum } from '@/lib/minimizedLastfmService';

const CTX = 'ListenBrainzService';
const LISTENBRAINZ_TIMEOUT_MS = 3500;
const USER_AGENT = 'LastfmGridApp/1.0 (+https://lastfm.paddez.com)';

export const PERIOD_TO_LB_RANGE: Record<string, string> = {
  '7day': 'week',
  '1month': 'month',
  '3month': 'quarter',
  '6month': 'half_yearly',
  '12month': 'year',
  overall: 'all_time',
};

export class ListenBrainzUserNotFoundError extends Error {
  constructor(username: string) {
    super(`ListenBrainz user not found: ${username}`);
    this.name = 'ListenBrainzUserNotFoundError';
  }
}

export class ListenBrainzRateLimitError extends Error {
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds = 5) {
    super(`ListenBrainz API rate limit exceeded`);
    this.name = 'ListenBrainzRateLimitError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface ListenBrainzArtistCredit {
  artist_credit_name: string;
  artist_mbid?: string | null;
  join_phrase?: string;
}

export interface ListenBrainzReleaseGroup {
  artist_mbids?: string[] | null;
  artist_name: string;
  artists?: ListenBrainzArtistCredit[] | null;
  caa_id?: number | null;
  caa_release_mbid?: string | null;
  listen_count: number;
  release_group_mbid?: string | null;
  release_group_name: string;
}

export interface ListenBrainzTopReleaseGroupsResponse {
  payload?: {
    count?: number;
    offset?: number;
    range?: string;
    total_release_group_count?: number;
    user_id?: string;
    release_groups?: ListenBrainzReleaseGroup[];
  };
}

export interface ListenBrainzFetchResult {
  releaseGroups: ListenBrainzReleaseGroup[];
  statsUnavailable: boolean;
}

function parseRetryAfterSeconds(response: Response): number {
  const resetHeader =
    response.headers?.get?.('x-ratelimit-reset-in') ??
    response.headers?.get?.('retry-after');
  if (!resetHeader) {
    return 5;
  }
  const parsed = Number(resetHeader);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 5;
  }
  return Math.min(Math.max(Math.ceil(parsed), 1), 60);
}

/**
 * Fetch with a bounded timeout and one retry for fast transport errors,
 * short 429 resets (<= 2s), or 5xx responses. Never retries after a full timeout
 * or on 404/400/204.
 */
async function fetchWithRetry(
  url: string,
  headers: Record<string, string>
): Promise<Response> {
  let lastError: unknown;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(LISTENBRAINZ_TIMEOUT_MS),
      });

      if (response.status === 429 && attempt === 0) {
        const rawReset =
          response.headers?.get?.('x-ratelimit-reset-in') ??
          response.headers?.get?.('retry-after');
        const resetSec = rawReset ? Number(rawReset) : NaN;
        if (Number.isFinite(resetSec) && resetSec > 0 && resetSec <= 2) {
          await response.body?.cancel?.().catch(() => {});
          logger.warn(
            CTX,
            `ListenBrainz 429 rate limit; retrying after ${resetSec}s`
          );
          await new Promise((resolve) =>
            setTimeout(resolve, Math.ceil(resetSec * 1000))
          );
          continue;
        }
        return response;
      }

      if (response.status >= 500 && attempt === 0) {
        await response.body?.cancel?.().catch(() => {});
        lastError = new Error(`ListenBrainz returned ${response.status}`);
        await new Promise((resolve) =>
          setTimeout(resolve, 150 + Math.random() * 150)
        );
        logger.warn(
          CTX,
          `Retrying ListenBrainz request (attempt ${attempt + 2})`
        );
        continue;
      }

      return response;
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === 'TimeoutError' || error.name === 'AbortError')
      ) {
        throw error;
      }
      lastError = error;
      if (attempt === 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, 150 + Math.random() * 150)
        );
        logger.warn(
          CTX,
          `Retrying ListenBrainz request after error (attempt ${attempt + 2})`
        );
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('ListenBrainz request failed');
}

/**
 * Fetches top release-groups (albums) for a ListenBrainz user and time period,
 * returning both the items and whether ListenBrainz reported 204 (stats not
 * yet generated for the range).
 */
export async function getTopReleaseGroupsResult(
  username: string,
  period: string,
  limit = 9
): Promise<ListenBrainzFetchResult> {
  if (!Object.prototype.hasOwnProperty.call(PERIOD_TO_LB_RANGE, period)) {
    throw new Error(`Invalid period: ${period}`);
  }

  const baseUrl = (
    process.env.LISTENBRAINZ_BASE_URL || 'https://api.listenbrainz.org'
  ).replace(/\/+$/, '');
  const range = PERIOD_TO_LB_RANGE[period];
  const apiUrl = `${baseUrl}/1/stats/user/${encodeURIComponent(username)}/release-groups?range=${encodeURIComponent(range)}&count=${limit}`;

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': USER_AGENT,
  };
  const token = (
    process.env.LISTENBRAINZ_TOKEN || process.env.LISTENBRAINZ
  )?.trim();
  if (token) {
    headers.Authorization = `Token ${token}`;
  }

  logger.info(
    CTX,
    `Fetching ListenBrainz stats for ${username}, range=${range}, limit=${limit}`
  );

  const response = await fetchWithRetry(apiUrl, headers);

  // ListenBrainz returns 204 with an empty body when stats haven't been
  // generated for a user+range (common for quarter/half_yearly).
  if (response.status === 204) {
    logger.info(
      CTX,
      `No ListenBrainz stats available (204) for ${username}, range=${range}`
    );
    return { releaseGroups: [], statsUnavailable: true };
  }

  if (response.status === 404) {
    await response.body?.cancel?.().catch(() => {});
    logger.info(CTX, `ListenBrainz user not found: ${username}`);
    throw new ListenBrainzUserNotFoundError(username);
  }

  if (response.status === 429) {
    const retryAfterSeconds = parseRetryAfterSeconds(response);
    await response.body?.cancel?.().catch(() => {});
    logger.warn(
      CTX,
      `ListenBrainz rate limit exceeded (429), retryAfter=${retryAfterSeconds}s`
    );
    throw new ListenBrainzRateLimitError(retryAfterSeconds);
  }

  if (!response.ok) {
    const errorText = (await response.text()).slice(0, 500);
    logger.error(
      CTX,
      `ListenBrainz API Error: ${response.status} ${response.statusText} - ${errorText}`
    );
    throw new Error(
      `Failed to fetch top albums from ListenBrainz: ${response.status} ${response.statusText}`
    );
  }

  const data: ListenBrainzTopReleaseGroupsResponse = await response.json();
  const releaseGroups = data?.payload?.release_groups;
  if (
    !data ||
    typeof data !== 'object' ||
    !data.payload ||
    !Array.isArray(releaseGroups)
  ) {
    logger.warn(
      CTX,
      `Unexpected ListenBrainz response structure for ${username}`
    );
    throw new Error('Unexpected ListenBrainz response structure');
  }

  logger.info(
    CTX,
    `Fetched ${releaseGroups.length} release groups from ListenBrainz for ${username}`
  );
  return { releaseGroups, statsUnavailable: false };
}

export async function getTopReleaseGroups(
  username: string,
  period: string,
  limit = 9
): Promise<ListenBrainzReleaseGroup[]> {
  const { releaseGroups } = await getTopReleaseGroupsResult(
    username,
    period,
    limit
  );
  return releaseGroups;
}

/**
 * Builds the canonical Cover Art Archive thumbnail URL for a release group.
 * Prefers the direct archive.org thumb500 URL when caa_release_mbid is a
 * valid UUID and caa_id is a positive safe integer (caa_id === 0 means missing).
 */
export function buildCoverArtArchiveUrl(rg: ListenBrainzReleaseGroup): string {
  if (!isValidMbid(rg.caa_release_mbid)) {
    return '';
  }
  if (rg.caa_id != null) {
    const caaId = typeof rg.caa_id === 'number' ? rg.caa_id : Number(rg.caa_id);
    if (Number.isSafeInteger(caaId) && caaId > 0) {
      return `https://archive.org/download/mbid-${rg.caa_release_mbid}/mbid-${rg.caa_release_mbid}-${caaId}_thumb500.jpg`;
    }
    return '';
  }
  return `https://coverartarchive.org/release/${rg.caa_release_mbid}/front-500`;
}

/**
 * Transforms ListenBrainz release-group stats into the shared MinimizedAlbum shape.
 * Prefers release_group_mbid for stable album identity and MusicBrainz linking.
 */
export function transformListenBrainzResponse(
  releaseGroups: ListenBrainzReleaseGroup[]
): MinimizedAlbum[] {
  if (!Array.isArray(releaseGroups)) {
    return [];
  }

  return releaseGroups
    .filter(
      (rg): rg is ListenBrainzReleaseGroup =>
        Boolean(rg) && typeof rg === 'object'
    )
    .map((rg): MinimizedAlbum => {
      const hasReleaseGroupMbid = isValidMbid(rg.release_group_mbid);
      const hasReleaseMbid = isValidMbid(rg.caa_release_mbid);
      const mbid = hasReleaseGroupMbid
        ? (rg.release_group_mbid as string)
        : hasReleaseMbid
          ? (rg.caa_release_mbid as string)
          : '';
      const mbidType = hasReleaseGroupMbid
        ? 'release-group'
        : hasReleaseMbid
          ? 'release'
          : undefined;

      const rawArtistMbid =
        (Array.isArray(rg.artist_mbids) ? rg.artist_mbids[0] : undefined) ??
        (Array.isArray(rg.artists) ? rg.artists[0]?.artist_mbid : undefined);
      const artistMbid = isValidMbid(rawArtistMbid) ? rawArtistMbid : '';

      return {
        name:
          typeof rg.release_group_name === 'string'
            ? rg.release_group_name
            : '',
        artist: {
          name: typeof rg.artist_name === 'string' ? rg.artist_name : '',
          mbid: artistMbid,
        },
        imageUrl: buildCoverArtArchiveUrl(rg),
        mbid,
        ...(mbidType ? { mbidType } : {}),
        playcount: Number(rg.listen_count) || 0,
      };
    });
}
