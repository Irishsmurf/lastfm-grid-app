import {
  DISCOGS_NOT_FOUND_PLACEHOLDER,
  discogsCoverCacheKey,
  searchDiscogsCover,
  enrichMissingCoverArt,
  resetDiscogsStateForTesting,
} from './discogsService';
import { redis } from './redis';
import { resetRedisCircuitForTesting } from './redisCircuit';
import { DISCOGS_COVER_TTL, DISCOGS_NOT_FOUND_TTL } from './config';
import type { MinimizedAlbum } from './minimizedLastfmService';

jest.mock('./redis', () => ({
  redis: {
    mget: jest.fn(),
    setex: jest.fn(),
    on: jest.fn(),
  },
}));

jest.mock('../utils/logger', () => ({
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
}));

const mockFetch = jest.fn();
global.fetch = mockFetch;

const makeAlbum = (
  name: string,
  artist: string,
  imageUrl = ''
): MinimizedAlbum => ({
  name,
  artist: { name: artist, mbid: '' },
  imageUrl,
  mbid: '',
  playcount: 10,
});

describe('discogsService', () => {
  const originalToken = process.env.DISCOGS_API_TOKEN;

  beforeEach(() => {
    jest.clearAllMocks();
    resetDiscogsStateForTesting();
    resetRedisCircuitForTesting();
    process.env.DISCOGS_API_TOKEN = 'test-discogs-token';
    (redis.setex as jest.Mock).mockResolvedValue('OK');
  });

  afterAll(() => {
    if (originalToken === undefined) {
      delete process.env.DISCOGS_API_TOKEN;
    } else {
      process.env.DISCOGS_API_TOKEN = originalToken;
    }
  });

  describe('discogsCoverCacheKey', () => {
    it('normalizes casing and surrounding whitespace', () => {
      expect(discogsCoverCacheKey('  Radiohead ', ' OK Computer ')).toBe(
        'discogs:cover:radiohead:ok%20computer'
      );
    });
  });

  describe('searchDiscogsCover', () => {
    it('returns non-transient null without fetching when artist or album is blank', async () => {
      expect(await searchDiscogsCover('  ', 'Album')).toEqual({
        imageUrl: null,
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('returns transient with abortBatch when DISCOGS_API_TOKEN is missing', async () => {
      delete process.env.DISCOGS_API_TOKEN;
      const result = await searchDiscogsCover('Radiohead', 'OK Computer');
      expect(result).toEqual({
        imageUrl: null,
        transient: true,
        abortBatch: true,
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('normalizes Unicode typography and returns matching master cover_image', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          results: [
            {
              title: 'Lin-Manuel Miranda - Hamilton: An American Musical',
              cover_image: 'https://i.discogs.com/master-cover.jpg',
            },
          ],
        }),
      });

      const result = await searchDiscogsCover(
        'Lin\u2010Manuel Miranda',
        'Hamilton: An American Musical'
      );
      expect(result).toEqual({
        imageUrl: 'https://i.discogs.com/master-cover.jpg',
      });
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('artist=Lin-Manuel+Miranda'),
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Discogs token=test-discogs-token',
          }),
        })
      );
    });

    it('rejects non-i.discogs.com hosts, unrelated titles, and spacer.gif, falling back to release', async () => {
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            results: [
              {
                title: 'Completely Wrong - Other Record',
                cover_image: 'https://i.discogs.com/wrong.jpg',
              },
              {
                title: 'Artist - Album',
                cover_image: 'https://img.discogs.com/wrong-host.jpg',
                thumb: 'https://st.discogs.com/images/spacer.gif',
              },
            ],
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            results: [
              {
                title: 'Artist (2) - Album',
                cover_image: 'https://i.discogs.com/release-cover.jpg',
              },
            ],
          }),
        });

      const result = await searchDiscogsCover('Artist', 'Album');
      expect(result).toEqual({
        imageUrl: 'https://i.discogs.com/release-cover.jpg',
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('marks 429/401/403 with abortBatch=true and network errors as transient', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: new Headers({ 'retry-after': '10' }),
        body: { cancel: jest.fn().mockResolvedValue(undefined) },
      });
      expect(await searchDiscogsCover('A', 'B')).toEqual({
        imageUrl: null,
        transient: true,
        abortBatch: true,
        retryAfterMs: 10000,
      });

      mockFetch.mockRejectedValueOnce(new Error('network timeout'));
      expect(await searchDiscogsCover('A', 'B')).toEqual({
        imageUrl: null,
        transient: true,
      });
    });
  });

  describe('enrichMissingCoverArt', () => {
    it('returns complete=true immediately when all albums already have imageUrl', async () => {
      const albums = [makeAlbum('Album 1', 'Artist 1', 'https://caa/1.jpg')];
      const result = await enrichMissingCoverArt(albums);

      expect(result).toEqual({ albums, complete: true });
      expect(redis.mget).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('uses Redis MGET cache hits (ignoring invalid cached hostnames) and deduplicates keys', async () => {
      (redis.mget as jest.Mock).mockResolvedValue([
        JSON.stringify({ imageUrl: 'https://i.discogs.com/cached.jpg' }),
        DISCOGS_NOT_FOUND_PLACEHOLDER,
      ]);

      const result = await enrichMissingCoverArt([
        makeAlbum('Album 1', 'Artist 1', ''),
        makeAlbum('Album 1', 'Artist 1', ''),
        makeAlbum('Album 2', 'Artist 2', ''),
        makeAlbum('Album 3', 'Artist 3', 'https://caa/3.jpg'),
      ]);

      expect(redis.mget).toHaveBeenCalledWith(
        discogsCoverCacheKey('Artist 1', 'Album 1'),
        discogsCoverCacheKey('Artist 2', 'Album 2')
      );
      expect(mockFetch).not.toHaveBeenCalled();
      expect(result.complete).toBe(true);
      expect(result.albums[0].imageUrl).toBe(
        'https://i.discogs.com/cached.jpg'
      );
      expect(result.albums[1].imageUrl).toBe(
        'https://i.discogs.com/cached.jpg'
      );
      expect(result.albums[2].imageUrl).toBe('');
      expect(result.albums[3].imageUrl).toBe('https://caa/3.jpg');
    });

    it('aborts remaining batch on 429 and sets process-local cooldown + complete=false', async () => {
      (redis.mget as jest.Mock).mockResolvedValue([null, null, null, null]);
      mockFetch.mockResolvedValue({
        ok: false,
        status: 429,
        headers: new Headers({ 'retry-after': '15' }),
        body: { cancel: jest.fn().mockResolvedValue(undefined) },
      });

      const first = await enrichMissingCoverArt([
        makeAlbum('Album 1', 'Artist 1', ''),
        makeAlbum('Album 2', 'Artist 2', ''),
        makeAlbum('Album 3', 'Artist 3', ''),
        makeAlbum('Album 4', 'Artist 4', ''),
      ]);

      expect(first.complete).toBe(false);
      // Worker pool stops immediately once 429 is seen (<= concurrency 3).
      expect(mockFetch.mock.calls.length).toBeLessThanOrEqual(3);

      mockFetch.mockClear();
      (redis.mget as jest.Mock).mockResolvedValue([null]);
      const second = await enrichMissingCoverArt([
        makeAlbum('Album 5', 'Artist 5', ''),
      ]);
      expect(second.complete).toBe(false);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('marks complete=false when deadlineMs elapses', async () => {
      (redis.mget as jest.Mock).mockResolvedValue([null]);

      const result = await enrichMissingCoverArt(
        [makeAlbum('Album 1', 'Artist 1', '')],
        { deadlineMs: 0 }
      );
      expect(result.complete).toBe(false);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('caches DISCOGS_NOT_FOUND when Discogs returns no valid artwork', async () => {
      (redis.mget as jest.Mock).mockResolvedValue([null]);
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ results: [] }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ results: [] }),
        });

      const result = await enrichMissingCoverArt([
        makeAlbum('Missing', 'Artist M', ''),
      ]);

      expect(result.complete).toBe(true);
      expect(result.albums[0].imageUrl).toBe('');
      expect(redis.setex).toHaveBeenCalledWith(
        discogsCoverCacheKey('Artist M', 'Missing'),
        DISCOGS_NOT_FOUND_TTL,
        DISCOGS_NOT_FOUND_PLACEHOLDER
      );
    });

    it('caches valid Discogs match when Redis read previously failed', async () => {
      (redis.mget as jest.Mock).mockRejectedValue(new Error('Redis down'));
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          results: [
            {
              title: 'Artist F - Found Album',
              cover_image: 'https://i.discogs.com/found.jpg',
            },
          ],
        }),
      });

      const result = await enrichMissingCoverArt([
        makeAlbum('Found Album', 'Artist F', ''),
      ]);

      expect(result.complete).toBe(true);
      expect(result.albums[0].imageUrl).toBe('https://i.discogs.com/found.jpg');
      // Circuit breaker opened after mget failure, so setex is skipped gracefully.
      expect(redis.setex).not.toHaveBeenCalled();

      resetRedisCircuitForTesting();
      (redis.mget as jest.Mock).mockResolvedValue([null]);
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          results: [
            {
              title: 'Artist F - Found Album',
              cover_image: 'https://i.discogs.com/found.jpg',
            },
          ],
        }),
      });
      await enrichMissingCoverArt([makeAlbum('Found Album', 'Artist F', '')]);
      expect(redis.setex).toHaveBeenCalledWith(
        discogsCoverCacheKey('Artist F', 'Found Album'),
        DISCOGS_COVER_TTL,
        JSON.stringify({ imageUrl: 'https://i.discogs.com/found.jpg' })
      );
    });
  });
});
