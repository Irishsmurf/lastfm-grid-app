/** @jest-environment node */
import { hasRemoteMatch } from 'next/dist/shared/lib/match-remote-pattern';
import nextConfig from '../next.config';

describe('Next.js Configuration & Regression Tests', () => {
  describe('Image Remote Patterns', () => {
    const allowedUrls = [
      'https://lastfm.freetls.fastly.net/i/u/300x300/466f8fd2eaf94f5a92d44c63ffc8b33a.jpg',
      'https://lastfm-img.freetls.fastly.net/i/u/300x300/1c2a2f3bee49cc952f5d0b7916e4e509.png',
      'https://lastfm-img2.freetls.fastly.net/i/u/300x300/7384e60ccd4592662d959e2ec5335864.jpg',
      'https://i.scdn.co/image/ab67616d0000b2731c2a2f3bee49cc952f5d0b79',
      'https://archive.org/download/mbid-1f7751cb-a4d2-43d8-acfb-22bb0ab629a9/mbid-1f7751cb-a4d2-43d8-acfb-22bb0ab629a9-16047826196_thumb500.jpg',
      'https://dn710609.ca.archive.org/0/items/mbid-1f7751cb-a4d2-43d8-acfb-22bb0ab629a9/mbid-1f7751cb-a4d2-43d8-acfb-22bb0ab629a9-16047826196_thumb500.jpg',
      'https://coverartarchive.org/release/1f7751cb-a4d2-43d8-acfb-22bb0ab629a9/front-500',
      'https://i.discogs.com/example/cover.jpg',
    ];

    const rejectedUrls = [
      'http://archive.org/download/mbid-123/cover.jpg',
      'https://evil.com/x.jpg',
      'https://d1234567.cloudfront.net/i/u/300x300/abc.jpg',
      'https://2a.akamaihd.net/i/u/300x300/xyz.png',
      'http://169.254.169.254/latest/meta-data',
    ];

    it('matches allowed cover hosts using Next.js real hasRemoteMatch and blocks disallowed hosts', () => {
      const remotePatterns = nextConfig.images?.remotePatterns || [];
      expect(remotePatterns.length).toBeGreaterThan(0);

      for (const urlStr of allowedUrls) {
        expect(hasRemoteMatch([], remotePatterns, new URL(urlStr))).toBe(true);
      }

      for (const urlStr of rejectedUrls) {
        expect(hasRemoteMatch([], remotePatterns, new URL(urlStr))).toBe(false);
      }
    });
  });
});
