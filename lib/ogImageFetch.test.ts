/** @jest-environment node */
import { fetchSafeOgImageDataUrl } from './ogImageFetch';

const mockFetch = jest.fn();
global.fetch = mockFetch;

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

describe('fetchSafeOgImageDataUrl', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('rejects non-allowlisted hosts without calling fetch', async () => {
    expect(
      await fetchSafeOgImageDataUrl('http://169.254.169.254/latest/meta-data')
    ).toBeNull();
    expect(
      await fetchSafeOgImageDataUrl('https://evil.example.com/pic.jpg')
    ).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('follows allowlisted redirects and returns base64 data URL for valid JPEG', async () => {
    mockFetch
      .mockResolvedValueOnce({
        status: 302,
        ok: false,
        headers: new Headers({
          location: 'https://dn710609.ca.archive.org/0/items/mbid-1/cover.jpg',
        }),
        body: { cancel: jest.fn().mockResolvedValue(undefined) },
      })
      .mockResolvedValueOnce({
        status: 200,
        ok: true,
        headers: new Headers({ 'content-type': 'image/jpeg; charset=utf-8' }),
        arrayBuffer: async () => JPEG_BYTES.buffer,
      });

    const result = await fetchSafeOgImageDataUrl(
      'https://archive.org/download/mbid-1/cover.jpg'
    );
    expect(result).toBe(
      `data:image/jpeg;base64,${Buffer.from(JPEG_BYTES).toString('base64')}`
    );
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('blocks redirects to non-allowlisted or internal hosts', async () => {
    mockFetch.mockResolvedValueOnce({
      status: 302,
      ok: false,
      headers: new Headers({ location: 'http://127.0.0.1:8080/secret' }),
      body: { cancel: jest.fn().mockResolvedValue(undefined) },
    });

    const result = await fetchSafeOgImageDataUrl(
      'https://archive.org/download/mbid-1/cover.jpg'
    );
    expect(result).toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects disallowed content types such as image/webp, image/svg+xml, and text/html', async () => {
    for (const mime of ['image/webp', 'image/svg+xml', 'text/html']) {
      mockFetch.mockResolvedValueOnce({
        status: 200,
        ok: true,
        headers: new Headers({ 'content-type': mime }),
        body: { cancel: jest.fn().mockResolvedValue(undefined) },
      });

      expect(
        await fetchSafeOgImageDataUrl('https://i.discogs.com/cover.webp')
      ).toBeNull();
    }
  });

  it('rejects mismatched magic bytes', async () => {
    mockFetch.mockResolvedValueOnce({
      status: 200,
      ok: true,
      headers: new Headers({ 'content-type': 'image/png' }),
      arrayBuffer: async () => JPEG_BYTES.buffer,
    });

    expect(
      await fetchSafeOgImageDataUrl('https://i.discogs.com/fake.png')
    ).toBeNull();
  });

  it('enforces maxBytes limit via Content-Length and streaming body', async () => {
    mockFetch.mockResolvedValueOnce({
      status: 200,
      ok: true,
      headers: new Headers({
        'content-type': 'image/png',
        'content-length': '5000000',
      }),
      body: { cancel: jest.fn().mockResolvedValue(undefined) },
    });

    expect(
      await fetchSafeOgImageDataUrl('https://i.discogs.com/huge.png', {
        maxBytes: 1024,
      })
    ).toBeNull();

    // Valid PNG within budget
    mockFetch.mockResolvedValueOnce({
      status: 200,
      ok: true,
      headers: new Headers({ 'content-type': 'image/png' }),
      arrayBuffer: async () => PNG_BYTES.buffer,
    });
    expect(
      await fetchSafeOgImageDataUrl('https://i.discogs.com/small.png', {
        maxBytes: 1024,
      })
    ).toBe(
      `data:image/png;base64,${Buffer.from(PNG_BYTES).toString('base64')}`
    );
  });
});
