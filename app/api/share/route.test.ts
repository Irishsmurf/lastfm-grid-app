import { POST } from './route';
import { redis } from '../../../lib/redis';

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
    set: jest.fn(),
    incr: jest.fn(),
    expire: jest.fn(),
    on: jest.fn(),
  },
}));

jest.mock('../../../utils/logger', () => ({
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
}));

jest.mock('../../../lib/metrics', () => ({
  apiRequestCounter: { inc: jest.fn() },
}));

jest.mock('nanoid', () => ({ nanoid: jest.fn(() => 'generated-id') }));

const ARTIST_MBID = 'e1194e66-e4f0-4351-9d26-ac95df530d0c';
const ALBUM_MBID = '98e51301-f705-4c6d-a11e-07fa8874c483';

const validAlbum = {
  name: 'Test Album',
  artist: { name: 'Test Artist', mbid: ARTIST_MBID },
  imageUrl:
    'https://archive.org/download/mbid-1f7751cb-a4d2-43d8-acfb-22bb0ab629a9/cover.jpg',
  mbid: ALBUM_MBID,
  mbidType: 'release-group' as const,
  playcount: 10,
};

const makeRequest = (
  body: unknown,
  headers?: Record<string, string>
): Parameters<typeof POST>[0] =>
  ({
    headers: new Headers(headers ?? {}),
    text: async () => {
      if (body === undefined) throw new Error('Invalid JSON');
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
    json: async () => {
      if (body === undefined) throw new Error('Invalid JSON');
      return body;
    },
  }) as unknown as Parameters<typeof POST>[0];

describe('POST /api/share', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (redis.set as jest.Mock).mockResolvedValue('OK');
    (redis.incr as jest.Mock).mockResolvedValue(1);
    (redis.expire as jest.Mock).mockResolvedValue(1);
  });

  it('creates a share record and strips extra/unknown properties', async () => {
    const response = await POST(
      makeRequest({
        username: '  testuser  ',
        period: '1month',
        albums: [{ ...validAlbum, evilExtraField: 'should-be-stripped' }],
      })
    );
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.sharedId).toBe('generated-id');

    expect(redis.set).toHaveBeenCalledTimes(1);
    const [key, payload] = (redis.set as jest.Mock).mock.calls[0];
    expect(key).toBe('share:generated-id');

    const stored = JSON.parse(payload);
    expect(stored).toMatchObject({
      id: 'generated-id',
      username: 'testuser',
      period: '1month',
      albums: [validAlbum],
    });
    expect(stored.albums[0].evilExtraField).toBeUndefined();
    expect(typeof stored.createdAt).toBe('string');
  });

  it('stores share records without an expiry so links never break', async () => {
    await POST(
      makeRequest({
        username: 'testuser',
        period: '1month',
        albums: [validAlbum],
      })
    );

    expect((redis.set as jest.Mock).mock.calls[0]).toHaveLength(2);
  });

  it('never caches its response', async () => {
    const response = await POST(
      makeRequest({
        username: 'testuser',
        period: '1month',
        albums: [validAlbum],
      })
    );
    expect(response.headers.get('Cache-Control')).toContain('no-store');
  });

  it('rejects oversized bodies with 413', async () => {
    const hugeBody = JSON.stringify({
      username: 'testuser',
      period: '1month',
      albums: [{ ...validAlbum, blob: 'A'.repeat(40_000) }],
    });
    const response = await POST(makeRequest(hugeBody));
    expect(response.status).toBe(413);
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('enforces per-IP rate limit with 429', async () => {
    (redis.incr as jest.Mock).mockResolvedValue(21);
    const response = await POST(
      makeRequest(
        {
          username: 'testuser',
          period: '1month',
          albums: [validAlbum],
        },
        { 'x-forwarded-for': '203.0.113.10' }
      )
    );
    expect(response.status).toBe(429);
    expect(redis.set).not.toHaveBeenCalled();
  });

  it.each([
    ['malformed JSON', undefined],
    ['a missing username', { period: '1month', albums: [validAlbum] }],
    [
      'a too-short username',
      { username: 'a', period: '1month', albums: [validAlbum] },
    ],
    [
      'a traversal username',
      { username: '..', period: '1month', albums: [validAlbum] },
    ],
    [
      'an invalid period',
      { username: 'testuser', period: 'yesterday', albums: [validAlbum] },
    ],
    ['missing albums', { username: 'testuser', period: '1month' }],
    [
      'an empty album list',
      { username: 'testuser', period: '1month', albums: [] },
    ],
    [
      'more albums than a grid holds',
      {
        username: 'testuser',
        period: '1month',
        albums: Array.from({ length: 26 }, () => validAlbum),
      },
    ],
    [
      'malformed album entries',
      {
        username: 'testuser',
        period: '1month',
        albums: [{ name: 'no artist' }],
      },
    ],
    [
      'SSRF imageUrl',
      {
        username: 'testuser',
        period: '1month',
        albums: [
          {
            ...validAlbum,
            imageUrl: 'http://169.254.169.254/latest/meta-data',
          },
        ],
      },
    ],
    [
      'missing playcount',
      {
        username: 'testuser',
        period: '1month',
        albums: [{ ...validAlbum, playcount: undefined }],
      },
    ],
    [
      'negative playcount',
      {
        username: 'testuser',
        period: '1month',
        albums: [{ ...validAlbum, playcount: -1 }],
      },
    ],
    [
      'invalid mbid path injection',
      {
        username: 'testuser',
        period: '1month',
        albums: [{ ...validAlbum, mbid: '../../user/evil' }],
      },
    ],
  ])('rejects %s with 400 and writes nothing', async (_label, body) => {
    const response = await POST(makeRequest(body));

    expect(response.status).toBe(400);
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('returns 503 when Redis is unavailable', async () => {
    (redis.set as jest.Mock).mockRejectedValue(new Error('Redis down'));

    const response = await POST(
      makeRequest({
        username: 'testuser',
        period: '1month',
        albums: [validAlbum],
      })
    );
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.message).toContain('Failed to save share data');
  });
});
