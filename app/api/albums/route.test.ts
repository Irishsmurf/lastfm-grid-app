import { GET } from './route';
import { redis } from '../../../lib/redis';
import { resetRedisCircuitForTesting } from '../../../lib/redisCircuit';
import { resetDiscogsStateForTesting } from '../../../lib/discogsService';
import { MinimizedAlbum } from '../../../lib/minimizedLastfmService';
import { apiRequestCounter, apiRequestDuration } from '../../../lib/metrics';

jest.mock('next/server', () => ({
  NextRequest: jest.fn(),
  NextResponse: {
    json: jest.fn(
      (
        body: unknown,
        init?: { status?: number; headers?: Record<string, string> }
      ) => ({
        status: init?.status ?? 200,
        headers: new Headers(init?.headers ?? {}),
        json: async () => body,
      })
    ),
  },
}));

jest.mock('../../../lib/redis', () => ({
  redis: {
    get: jest.fn(),
    set: jest.fn(),
    setex: jest.fn(),
    mget: jest.fn(),
    on: jest.fn(),
  },
}));

const mockResolveSpotifyLinks = jest.fn(async () => ({
  links: {},
  complete: true,
}));
jest.mock('../../../lib/spotifyService', () => ({
  resolveSpotifyLinks: (...args: unknown[]) =>
    (mockResolveSpotifyLinks as (...a: unknown[]) => unknown)(...args),
}));

jest.mock('../../../utils/logger', () => ({
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
}));

jest.mock('../../../lib/metrics', () => ({
  apiRequestCounter: { inc: jest.fn() },
  apiRequestDuration: { startTimer: jest.fn(() => jest.fn()) },
  lastfmAlbumCount: { inc: jest.fn() },
  spotifyLinkCount: { inc: jest.fn() },
}));

const mockFetch = jest.fn();
global.fetch = mockFetch;

const RELEASE_MBID = '1f7751cb-a4d2-43d8-acfb-22bb0ab629a9';
const RG_MBID = '98e51301-f705-4c6d-a11e-07fa8874c483';
const ARTIST_MBID = 'e1194e66-e4f0-4351-9d26-ac95df530d0c';

const createMockRequest = (username: string, period: string, limit = '9') => {
  const url = `http://localhost:3000/api/albums?username=${encodeURIComponent(username)}&period=${encodeURIComponent(period)}&limit=${encodeURIComponent(limit)}`;
  return new Request(url) as any;
};

describe('GET /api/albums', () => {
  let mockEnd: jest.Mock;
  const originalDiscogsToken = process.env.DISCOGS_API_TOKEN;

  beforeEach(() => {
    jest.clearAllMocks();
    resetRedisCircuitForTesting();
    resetDiscogsStateForTesting();
    mockResolveSpotifyLinks.mockResolvedValue({ links: {}, complete: true });
    delete process.env.DISCOGS_API_TOKEN;
    delete process.env.LISTENBRAINZ_TOKEN;
    delete process.env.LISTENBRAINZ;
    delete process.env.LISTENBRAINZ_BASE_URL;

    mockEnd = jest.fn();
    (apiRequestDuration.startTimer as jest.Mock).mockReturnValue(mockEnd);
  });

  afterAll(() => {
    if (originalDiscogsToken === undefined) {
      delete process.env.DISCOGS_API_TOKEN;
    } else {
      process.env.DISCOGS_API_TOKEN = originalDiscogsToken;
    }
  });

  it('trims and lowercases username in Redis cache key and returns cached data', async () => {
    const mockCachedData: MinimizedAlbum[] = [
      {
        name: 'Test Album',
        artist: { name: 'Test Artist', mbid: ARTIST_MBID },
        imageUrl: 'https://archive.org/download/mbid-1/cover.jpg',
        mbid: RG_MBID,
        mbidType: 'release-group',
        playcount: 10,
      },
    ];
    (redis.get as jest.Mock)
      .mockResolvedValueOnce(null) // user-not-found key
      .mockResolvedValueOnce(JSON.stringify(mockCachedData));

    const req = createMockRequest('  TestUser ', '7day');
    const response = await GET(req);
    const data = await response.json();

    expect(redis.get).toHaveBeenCalledWith(
      'listenbrainz:albums:testuser:7day:9:minimized'
    );
    expect(mockFetch).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(data.albums).toEqual(mockCachedData);
  });

  it('should fetch from ListenBrainz on cache miss and cache the transformed result', async () => {
    const mockUsername = 'testuser';
    const mockPeriod = '1month';
    const mockListenBrainzData = {
      payload: {
        release_groups: [
          {
            artist_mbids: [ARTIST_MBID],
            artist_name: 'Test Artist',
            caa_id: 12345,
            caa_release_mbid: RELEASE_MBID,
            listen_count: 120,
            release_group_mbid: RG_MBID,
            release_group_name: 'Fetched Album',
          },
        ],
      },
    };

    const expectedAlbums: MinimizedAlbum[] = [
      {
        name: 'Fetched Album',
        artist: { name: 'Test Artist', mbid: ARTIST_MBID },
        imageUrl: `https://archive.org/download/mbid-${RELEASE_MBID}/mbid-${RELEASE_MBID}-12345_thumb500.jpg`,
        mbid: RG_MBID,
        mbidType: 'release-group',
        playcount: 120,
      },
    ];

    (redis.get as jest.Mock).mockResolvedValue(null);
    (redis.setex as jest.Mock).mockResolvedValue('OK');
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: jest.fn().mockResolvedValue(mockListenBrainzData),
    });

    const req = createMockRequest(mockUsername, mockPeriod);
    const response = await GET(req);
    const responseBody = await response.json();

    expect(redis.setex).toHaveBeenCalledWith(
      `listenbrainz:albums:${mockUsername}:${mockPeriod}:9:minimized`,
      3600,
      JSON.stringify(expectedAlbums)
    );
    expect(redis.set).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(responseBody.albums).toEqual(expectedAlbums);
    expect(response.headers.get('Vercel-CDN-Cache-Control')).toContain(
      'max-age=3600'
    );
  });

  it('enriches albums missing CAA artwork via Discogs outside handleCaching and uses short TTL if incomplete', async () => {
    process.env.DISCOGS_API_TOKEN = 'test-discogs-token';

    (redis.get as jest.Mock).mockResolvedValue(null);
    (redis.mget as jest.Mock).mockResolvedValue([null]);
    (redis.setex as jest.Mock).mockResolvedValue('OK');

    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          payload: {
            release_groups: [
              {
                artist_mbids: [],
                artist_name: 'Hitsujibungaku',
                caa_id: null,
                caa_release_mbid: null,
                listen_count: 200,
                release_group_mbid: RG_MBID,
                release_group_name: 'Sample Album',
              },
            ],
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          results: [
            {
              title: 'Hitsujibungaku - Sample Album',
              cover_image: 'https://i.discogs.com/fallback.jpg',
            },
          ],
        }),
      });

    const response = await GET(createMockRequest('testuser', '1month'));
    const responseBody = await response.json();

    expect(response.status).toBe(200);
    expect(responseBody.albums).toEqual([
      {
        name: 'Sample Album',
        artist: { name: 'Hitsujibungaku', mbid: '' },
        imageUrl: 'https://i.discogs.com/fallback.jpg',
        mbid: RG_MBID,
        mbidType: 'release-group',
        playcount: 200,
      },
    ]);
    // Base ListenBrainz entry cached without Discogs imageUrl baked into the albums key:
    expect(redis.setex).toHaveBeenCalledWith(
      'listenbrainz:albums:testuser:1month:9:minimized',
      3600,
      expect.stringContaining('"imageUrl":""')
    );

    // Incomplete Spotify/Discogs sets short edge TTL max-age=30
    mockResolveSpotifyLinks.mockResolvedValueOnce({
      links: {},
      complete: false,
    });
    const partialRes = await GET(createMockRequest('testuser', '1month'));
    expect(partialRes.headers.get('Vercel-CDN-Cache-Control')).toContain(
      'max-age=30'
    );
  });

  it('should return 200 with reason stats_unavailable when ListenBrainz returns 204', async () => {
    (redis.get as jest.Mock).mockResolvedValue(null);
    (redis.setex as jest.Mock).mockResolvedValue('OK');
    mockFetch.mockResolvedValue({
      ok: true,
      status: 204,
      json: jest.fn(),
    });

    const response = await GET(createMockRequest('testuser', '3month'));
    const responseBody = await response.json();

    expect(response.status).toBe(200);
    expect(responseBody).toEqual({
      albums: [],
      spotify: {},
      reason: 'stats_unavailable',
    });
    expect(response.headers.get('Vercel-CDN-Cache-Control')).toContain(
      'max-age=600'
    );
  });

  it('negative-caches 404 unknown ListenBrainz users and serves CDN max-age=60', async () => {
    (redis.get as jest.Mock).mockResolvedValue(null);
    (redis.setex as jest.Mock).mockResolvedValue('OK');
    mockFetch.mockResolvedValue({
      ok: false,
      status: 404,
      statusText: 'Not Found',
      body: { cancel: jest.fn().mockResolvedValue(undefined) },
    });

    const response = await GET(createMockRequest('NonExistentUser', '1month'));
    const responseBody = await response.json();

    expect(response.status).toBe(404);
    expect(responseBody.message).toContain('ListenBrainz user not found');
    expect(response.headers.get('Vercel-CDN-Cache-Control')).toContain(
      'max-age=60'
    );
    expect(redis.setex).toHaveBeenCalledWith(
      'listenbrainz:user-not-found:nonexistentuser',
      120,
      '1'
    );

    // Subsequent hit returns 404 straight from Redis without hitting ListenBrainz
    mockFetch.mockClear();
    (redis.get as jest.Mock).mockResolvedValueOnce('1');
    const cached404 = await GET(createMockRequest('NonExistentUser', '7day'));
    expect(cached404.status).toBe(404);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('returns 429 with Retry-After when ListenBrainz rate-limits', async () => {
    (redis.get as jest.Mock).mockResolvedValue(null);
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      headers: new Headers({ 'x-ratelimit-reset-in': '9' }),
      body: { cancel: jest.fn().mockResolvedValue(undefined) },
    });

    const response = await GET(createMockRequest('testuser', '1month'));
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('9');
  });

  it('rejects malformed limit strings like 9abc and traversal usernames like .. with 400', async () => {
    const badLimit = await GET(createMockRequest('testuser', '7day', '9abc'));
    expect(badLimit.status).toBe(400);

    const traversal = await GET(createMockRequest('..', '7day', '9'));
    expect(traversal.status).toBe(400);

    const blank = await GET(createMockRequest('   ', '7day', '9'));
    expect(blank.status).toBe(400);
  });

  it('should call end() and increment counter on invalid period and missing params', async () => {
    const badPeriod = await GET(
      createMockRequest('testuser', 'badperiod', '9')
    );
    expect(badPeriod.status).toBe(400);
    expect(mockEnd).toHaveBeenCalled();
    expect(apiRequestCounter.inc).toHaveBeenCalledWith(
      expect.objectContaining({ status_code: '400' })
    );

    const missingReq = new Request('http://localhost:3000/api/albums') as any;
    const missingRes = await GET(missingReq);
    expect(missingRes.status).toBe(400);
  });

  it('should return 500 when a network error is thrown', async () => {
    (redis.get as jest.Mock).mockResolvedValue(null);
    mockFetch.mockRejectedValue(new Error('Network error'));

    const response = await GET(createMockRequest('testuser', 'overall'));
    const responseBody = await response.json();

    expect(response.status).toBe(500);
    expect(responseBody.message).toBe('Error fetching albums');
  });
});
