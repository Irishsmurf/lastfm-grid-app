import {
  resolveSpotifyLinks,
  spotifyLinkCacheKey,
  SPOTIFY_NOT_FOUND_PLACEHOLDER,
  resetSpotifyTokenCacheForTesting,
} from './spotifyService';
import { redis } from './redis';
import { resetRedisCircuitForTesting } from './redisCircuit';
import { SPOTIFY_LINK_TTL, SPOTIFY_NOT_FOUND_TTL } from './config';
import type { MinimizedAlbum } from './minimizedLastfmService';

jest.mock('./redis', () => ({
  redis: {
    get: jest.fn(),
    setex: jest.fn(),
    mget: jest.fn(),
    del: jest.fn(),
    on: jest.fn(),
  },
}));

jest.mock('../utils/logger', () => ({
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
}));

const mockFetch = jest.fn();
global.fetch = mockFetch;

const album = (name: string, artist: string, mbid: string): MinimizedAlbum => ({
  name,
  artist: { name: artist, mbid: `${mbid}-artist` },
  imageUrl: `${mbid}.jpg`,
  mbid,
  playcount: 1,
});

const spotifySearchResponse = (url: string | null) => ({
  ok: true,
  status: 200,
  json: async () => ({
    albums: { items: url ? [{ external_urls: { spotify: url } }] : [] },
  }),
});

describe('spotifyLinkCacheKey', () => {
  it('matches the key format used by the single-album route', () => {
    expect(spotifyLinkCacheKey('Test Artist', 'Test Album')).toBe(
      'spotify:link:Test%20Artist:Test%20Album'
    );
  });

  it('encodes characters that would otherwise break key structure', () => {
    expect(spotifyLinkCacheKey('A:B', 'C:D')).toBe('spotify:link:A%3AB:C%3AD');
  });
});

describe('resolveSpotifyLinks', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetSpotifyTokenCacheForTesting();
    resetRedisCircuitForTesting();
    process.env.SPOTIFY_CLIENT_ID = 'test-client-id';
    process.env.SPOTIFY_CLIENT_SECRET = 'test-client-secret';
    (redis.get as jest.Mock).mockResolvedValue('cached-token');
    (redis.setex as jest.Mock).mockResolvedValue('OK');
    (redis.del as jest.Mock).mockResolvedValue(1);
  });

  it('returns cached links in one MGET without hitting Spotify', async () => {
    (redis.mget as jest.Mock).mockResolvedValue([
      JSON.stringify({ spotifyUrl: 'https://open.spotify.com/album/1' }),
      SPOTIFY_NOT_FOUND_PLACEHOLDER,
    ]);

    const result = await resolveSpotifyLinks([
      album('Album 1', 'Artist 1', 'mbid-1'),
      album('Album 2', 'Artist 2', 'mbid-2'),
    ]);

    expect(redis.mget).toHaveBeenCalledTimes(1);
    expect(redis.mget).toHaveBeenCalledWith(
      'spotify:link:Artist%201:Album%201',
      'spotify:link:Artist%202:Album%202'
    );
    expect(mockFetch).not.toHaveBeenCalled();
    expect(result.complete).toBe(true);
    expect(result.links).toEqual({
      'mbid-1': 'https://open.spotify.com/album/1',
      'mbid-2': null,
    });
  });

  it('searches for misses and writes them through with the right TTLs', async () => {
    (redis.mget as jest.Mock).mockResolvedValue([null, null]);
    mockFetch
      .mockResolvedValueOnce(
        spotifySearchResponse('https://open.spotify.com/album/found')
      )
      .mockResolvedValueOnce(spotifySearchResponse(null));

    const result = await resolveSpotifyLinks([
      album('Found', 'Artist F', 'mbid-found'),
      album('Missing', 'Artist M', 'mbid-missing'),
    ]);

    expect(result.complete).toBe(true);
    expect(result.links).toEqual({
      'mbid-found': 'https://open.spotify.com/album/found',
      'mbid-missing': null,
    });

    expect(redis.setex).toHaveBeenCalledWith(
      'spotify:link:Artist%20F:Found',
      SPOTIFY_LINK_TTL,
      JSON.stringify({ spotifyUrl: 'https://open.spotify.com/album/found' })
    );
    expect(redis.setex).toHaveBeenCalledWith(
      'spotify:link:Artist%20M:Missing',
      SPOTIFY_NOT_FOUND_TTL,
      SPOTIFY_NOT_FOUND_PLACEHOLDER
    );
  });

  it('resolves unmapped albums (empty mbid) using normalized fallback keys', async () => {
    (redis.mget as jest.Mock).mockResolvedValue([null, null]);
    mockFetch
      .mockResolvedValueOnce(
        spotifySearchResponse('https://open.spotify.com/album/keyed')
      )
      .mockResolvedValueOnce(
        spotifySearchResponse('https://open.spotify.com/album/unkeyed')
      );

    const result = await resolveSpotifyLinks([
      album('Keyed', 'Artist K', 'mbid-k'),
      { ...album('Unkeyed', 'Artist U', ''), mbid: '' },
    ]);

    expect(result.complete).toBe(true);
    expect(result.links).toEqual({
      'mbid-k': 'https://open.spotify.com/album/keyed',
      'unmapped:artist u::unkeyed': 'https://open.spotify.com/album/unkeyed',
    });
  });

  it('returns early with no Redis call when nothing has artist/album names', async () => {
    const result = await resolveSpotifyLinks([]);

    expect(redis.mget).not.toHaveBeenCalled();
    expect(result).toEqual({ links: {}, complete: true });
  });

  it('memoizes tokens retrieved from Redis across subsequent searches in the same instance', async () => {
    (redis.mget as jest.Mock).mockResolvedValue([null, null]);
    (redis.get as jest.Mock).mockResolvedValue(
      JSON.stringify({
        accessToken: 'redis-json-token',
        expiresAt: Date.now() + 600_000,
      })
    );
    mockFetch
      .mockResolvedValueOnce(
        spotifySearchResponse('https://open.spotify.com/album/a')
      )
      .mockResolvedValueOnce(
        spotifySearchResponse('https://open.spotify.com/album/b')
      );

    const result = await resolveSpotifyLinks([
      album('A', 'Artist A', 'mbid-a'),
      album('B', 'Artist B', 'mbid-b'),
    ]);

    expect(result.complete).toBe(true);
    expect(redis.get).toHaveBeenCalledTimes(1);
  });

  it('invalidates cached token and retries once on Spotify 401', async () => {
    (redis.mget as jest.Mock).mockResolvedValue([null]);
    (redis.get as jest.Mock).mockResolvedValue('stale-token');

    mockFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        body: { cancel: jest.fn().mockResolvedValue(undefined) },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          access_token: 'fresh-token',
          expires_in: 3600,
        }),
      })
      .mockResolvedValueOnce(
        spotifySearchResponse('https://open.spotify.com/album/recovered')
      );

    const result = await resolveSpotifyLinks([
      album('Album 1', 'Artist 1', 'mbid-1'),
    ]);

    expect(redis.del).toHaveBeenCalledWith('spotify:accessToken');
    expect(result.complete).toBe(true);
    expect(result.links['mbid-1']).toBe(
      'https://open.spotify.com/album/recovered'
    );
  });

  it('aborts remaining batch and cools down on Spotify 429', async () => {
    (redis.mget as jest.Mock).mockResolvedValue([null, null, null, null]);
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      headers: new Headers({ 'retry-after': '15' }),
      body: { cancel: jest.fn().mockResolvedValue(undefined) },
    });

    const first = await resolveSpotifyLinks([
      album('A1', 'Artist 1', 'm1'),
      album('A2', 'Artist 2', 'm2'),
      album('A3', 'Artist 3', 'm3'),
      album('A4', 'Artist 4', 'm4'),
    ]);

    expect(first.complete).toBe(false);
    expect(first.links).toEqual({});

    mockFetch.mockClear();
    (redis.mget as jest.Mock).mockResolvedValue([null]);
    const second = await resolveSpotifyLinks([album('A5', 'Artist 5', 'm5')]);
    expect(second.complete).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('degrades to a full miss and fetches token from Spotify when Redis is down', async () => {
    (redis.mget as jest.Mock).mockRejectedValue(new Error('Redis down'));
    (redis.get as jest.Mock).mockRejectedValue(new Error('Redis down'));
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          access_token: 'fresh-spotify-token',
          expires_in: 3600,
        }),
      })
      .mockResolvedValueOnce(
        spotifySearchResponse('https://open.spotify.com/album/redis-down')
      );

    const result = await resolveSpotifyLinks([
      album('Album Z', 'Artist Z', 'mbid-z'),
    ]);

    expect(result.complete).toBe(true);
    expect(result.links['mbid-z']).toBe(
      'https://open.spotify.com/album/redis-down'
    );
  });

  it('still returns and memoizes token when redis.setex fails during token refresh', async () => {
    (redis.mget as jest.Mock).mockResolvedValue([null]);
    (redis.get as jest.Mock).mockResolvedValue(null);
    (redis.setex as jest.Mock).mockRejectedValue(new Error('Redis write down'));

    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          access_token: 'memoized-token',
          expires_in: 3600,
        }),
      })
      .mockResolvedValueOnce(
        spotifySearchResponse('https://open.spotify.com/album/1')
      )
      .mockResolvedValueOnce(
        spotifySearchResponse('https://open.spotify.com/album/2')
      );

    const first = await resolveSpotifyLinks([
      album('Album 1', 'Artist 1', 'mbid-1'),
    ]);
    expect(first.links['mbid-1']).toBe('https://open.spotify.com/album/1');

    resetRedisCircuitForTesting();
    (redis.mget as jest.Mock).mockResolvedValue([null]);
    const second = await resolveSpotifyLinks([
      album('Album 2', 'Artist 2', 'mbid-2'),
    ]);
    expect(second.links['mbid-2']).toBe('https://open.spotify.com/album/2');
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('leaves album key absent and sets complete=false on transient Spotify failure', async () => {
    (redis.mget as jest.Mock).mockResolvedValue([null]);
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 503,
      body: { cancel: jest.fn().mockResolvedValue(undefined) },
    });

    const result = await resolveSpotifyLinks([
      album('Transient Album', 'Artist T', 'mbid-t'),
    ]);

    expect('mbid-t' in result.links).toBe(false);
    expect(result.complete).toBe(false);
    expect(redis.setex).not.toHaveBeenCalled();
  });

  it('reports incomplete rather than stalling when the deadline elapses', async () => {
    (redis.mget as jest.Mock).mockResolvedValue([null, null, null]);

    const result = await resolveSpotifyLinks(
      [
        album('A', 'Artist A', 'mbid-a'),
        album('B', 'Artist B', 'mbid-b'),
        album('C', 'Artist C', 'mbid-c'),
      ],
      { deadlineMs: 0 }
    );

    expect(mockFetch).not.toHaveBeenCalled();
    expect(result.complete).toBe(false);
  });
});
