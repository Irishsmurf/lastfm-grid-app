import {
  PERIOD_TO_LB_RANGE,
  ListenBrainzUserNotFoundError,
  ListenBrainzRateLimitError,
  getTopReleaseGroups,
  getTopReleaseGroupsResult,
  buildCoverArtArchiveUrl,
  transformListenBrainzResponse,
  type ListenBrainzReleaseGroup,
} from './listenbrainzService';

jest.mock('../utils/logger', () => ({
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
}));

const mockFetch = jest.fn();
global.fetch = mockFetch;

const RELEASE_MBID = '1f7751cb-a4d2-43d8-acfb-22bb0ab629a9';
const RG_MBID = '98e51301-f705-4c6d-a11e-07fa8874c483';
const ARTIST_MBID = 'e1194e66-e4f0-4351-9d26-ac95df530d0c';

describe('listenbrainzService', () => {
  const originalToken = process.env.LISTENBRAINZ_TOKEN;
  const originalLegacyToken = process.env.LISTENBRAINZ;
  const originalBaseUrl = process.env.LISTENBRAINZ_BASE_URL;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.LISTENBRAINZ_TOKEN;
    delete process.env.LISTENBRAINZ;
    delete process.env.LISTENBRAINZ_BASE_URL;
  });

  afterAll(() => {
    if (originalToken === undefined) {
      delete process.env.LISTENBRAINZ_TOKEN;
    } else {
      process.env.LISTENBRAINZ_TOKEN = originalToken;
    }
    if (originalLegacyToken === undefined) {
      delete process.env.LISTENBRAINZ;
    } else {
      process.env.LISTENBRAINZ = originalLegacyToken;
    }
    if (originalBaseUrl === undefined) {
      delete process.env.LISTENBRAINZ_BASE_URL;
    } else {
      process.env.LISTENBRAINZ_BASE_URL = originalBaseUrl;
    }
  });

  describe('PERIOD_TO_LB_RANGE', () => {
    it('maps all six supported UI periods to ListenBrainz ranges', () => {
      expect(PERIOD_TO_LB_RANGE).toEqual({
        '7day': 'week',
        '1month': 'month',
        '3month': 'quarter',
        '6month': 'half_yearly',
        '12month': 'year',
        overall: 'all_time',
      });
    });
  });

  describe('buildCoverArtArchiveUrl', () => {
    it('uses direct archive.org thumb500 URL when caa_release_mbid is a UUID and caa_id is positive', () => {
      const rg: ListenBrainzReleaseGroup = {
        artist_name: 'Artist',
        release_group_name: 'Album',
        listen_count: 10,
        caa_release_mbid: RELEASE_MBID,
        caa_id: 987654,
      };
      expect(buildCoverArtArchiveUrl(rg)).toBe(
        `https://archive.org/download/mbid-${RELEASE_MBID}/mbid-${RELEASE_MBID}-987654_thumb500.jpg`
      );
    });

    it('returns empty string when caa_id is 0 or non-UUID caa_release_mbid', () => {
      expect(
        buildCoverArtArchiveUrl({
          artist_name: 'Artist',
          release_group_name: 'Album',
          listen_count: 10,
          caa_release_mbid: RELEASE_MBID,
          caa_id: 0,
        })
      ).toBe('');

      expect(
        buildCoverArtArchiveUrl({
          artist_name: 'Artist',
          release_group_name: 'Album',
          listen_count: 10,
          caa_release_mbid: '../../bad-mbid',
          caa_id: 123,
        })
      ).toBe('');
    });

    it('falls back to coverartarchive.org when caa_id is null but caa_release_mbid is valid UUID', () => {
      const rg: ListenBrainzReleaseGroup = {
        artist_name: 'Artist',
        release_group_name: 'Album',
        listen_count: 10,
        caa_release_mbid: RELEASE_MBID,
        caa_id: null,
      };
      expect(buildCoverArtArchiveUrl(rg)).toBe(
        `https://coverartarchive.org/release/${RELEASE_MBID}/front-500`
      );
    });
  });

  describe('transformListenBrainzResponse', () => {
    it('prefers release_group_mbid for MusicBrainz link stability and builds CAA artwork', () => {
      const result = transformListenBrainzResponse([
        {
          artist_mbids: [ARTIST_MBID],
          artist_name: 'Los Campesinos!',
          caa_id: 16047826196,
          caa_release_mbid: RELEASE_MBID,
          listen_count: 242,
          release_group_mbid: RG_MBID,
          release_group_name: 'Sick Scenes',
        },
      ]);

      expect(result).toEqual([
        {
          name: 'Sick Scenes',
          artist: { name: 'Los Campesinos!', mbid: ARTIST_MBID },
          imageUrl: `https://archive.org/download/mbid-${RELEASE_MBID}/mbid-${RELEASE_MBID}-16047826196_thumb500.jpg`,
          mbid: RG_MBID,
          mbidType: 'release-group',
          playcount: 242,
        },
      ]);
    });

    it('falls back to caa_release_mbid when release_group_mbid is missing and sanitizes invalid MBIDs/nulls', () => {
      const result = transformListenBrainzResponse([
        {
          artist_mbids: null,
          artists: [{ artist_credit_name: 'A', artist_mbid: ARTIST_MBID }],
          artist_name: 'A',
          caa_id: 42,
          caa_release_mbid: RELEASE_MBID,
          listen_count: 50,
          release_group_mbid: null,
          release_group_name: 'Release Fallback Album',
        },
        {
          artist_mbids: 'not-an-array' as any,
          artists: null,
          artist_name: 'Hitsujibungaku',
          caa_id: null,
          caa_release_mbid: null,
          listen_count: 2295,
          release_group_mbid: null,
          release_group_name: 'Unmapped Album',
        },
        null as any,
      ]);

      expect(result).toEqual([
        {
          name: 'Release Fallback Album',
          artist: { name: 'A', mbid: ARTIST_MBID },
          imageUrl: `https://archive.org/download/mbid-${RELEASE_MBID}/mbid-${RELEASE_MBID}-42_thumb500.jpg`,
          mbid: RELEASE_MBID,
          mbidType: 'release',
          playcount: 50,
        },
        {
          name: 'Unmapped Album',
          artist: { name: 'Hitsujibungaku', mbid: '' },
          imageUrl: '',
          mbid: '',
          playcount: 2295,
        },
      ]);
    });
  });

  describe('getTopReleaseGroups & getTopReleaseGroupsResult', () => {
    it('fetches release groups and sends Authorization header from LISTENBRAINZ_TOKEN or legacy LISTENBRAINZ', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          payload: {
            release_groups: [
              {
                artist_name: 'Artist',
                release_group_name: 'Album',
                listen_count: 10,
              },
            ],
          },
        }),
      });

      const res1 = await getTopReleaseGroups('paddez', '1month', 9);
      expect(res1).toHaveLength(1);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.listenbrainz.org/1/stats/user/paddez/release-groups?range=month&count=9',
        expect.objectContaining({
          headers: expect.not.objectContaining({
            Authorization: expect.any(String),
          }),
        })
      );

      process.env.LISTENBRAINZ = '  legacy-token  ';
      await getTopReleaseGroups('paddez', 'overall', 16);
      expect(mockFetch).toHaveBeenLastCalledWith(
        'https://api.listenbrainz.org/1/stats/user/paddez/release-groups?range=all_time&count=16',
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Token legacy-token',
          }),
        })
      );
    });

    it('rejects invalid or prototype-inherited periods', async () => {
      await expect(getTopReleaseGroups('paddez', 'toString')).rejects.toThrow(
        'Invalid period'
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('returns statsUnavailable=true and empty array on 204 No Content', async () => {
      const jsonSpy = jest.fn();
      mockFetch.mockResolvedValue({
        ok: true,
        status: 204,
        json: jsonSpy,
      });

      const result = await getTopReleaseGroupsResult('paddez', '3month', 9);
      expect(result).toEqual({ releaseGroups: [], statsUnavailable: true });
      expect(jsonSpy).not.toHaveBeenCalled();
    });

    it('throws ListenBrainzUserNotFoundError on 404 without retrying', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        body: { cancel: jest.fn().mockResolvedValue(undefined) },
      });

      await expect(
        getTopReleaseGroups('nobody_here', '1month')
      ).rejects.toThrow(ListenBrainzUserNotFoundError);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('retries once on short 429 reset and throws ListenBrainzRateLimitError on persistent 429', async () => {
      mockFetch
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          headers: new Headers({ 'x-ratelimit-reset-in': '0.01' }),
          body: { cancel: jest.fn().mockResolvedValue(undefined) },
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ payload: { release_groups: [] } }),
        });

      expect(await getTopReleaseGroups('paddez', '7day')).toEqual([]);
      expect(mockFetch).toHaveBeenCalledTimes(2);

      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: new Headers({ 'x-ratelimit-reset-in': '12' }),
        body: { cancel: jest.fn().mockResolvedValue(undefined) },
      });

      await expect(getTopReleaseGroups('paddez', '7day')).rejects.toThrow(
        ListenBrainzRateLimitError
      );
    });

    it('throws on malformed 200 JSON missing payload.release_groups', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({}),
      });

      await expect(getTopReleaseGroups('paddez', '1month')).rejects.toThrow(
        'Unexpected ListenBrainz response structure'
      );
    });

    it('does not retry on TimeoutError and retries once on 5xx', async () => {
      const timeoutErr = new Error('Timed out');
      timeoutErr.name = 'TimeoutError';
      mockFetch.mockRejectedValueOnce(timeoutErr);

      await expect(getTopReleaseGroups('paddez', '7day')).rejects.toThrow(
        'Timed out'
      );
      expect(mockFetch).toHaveBeenCalledTimes(1);

      mockFetch
        .mockResolvedValueOnce({
          ok: false,
          status: 503,
          statusText: 'Service Unavailable',
          body: { cancel: jest.fn().mockResolvedValue(undefined) },
          text: async () => 'busy',
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            payload: {
              release_groups: [
                {
                  artist_name: 'Retry Artist',
                  release_group_name: 'Retry Album',
                  listen_count: 5,
                },
              ],
            },
          }),
        });

      const result = await getTopReleaseGroups('paddez', '7day');
      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(result).toHaveLength(1);
    });
  });
});
