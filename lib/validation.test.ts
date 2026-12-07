import {
  isValidMbid,
  isValidShareId,
  sanitizeUsername,
  isAllowedCoverImageUrl,
  isAllowedDiscogsImageUrl,
  isValidSpotifyUrl,
  albumSpotifyKey,
  getOwnRecordValue,
} from './validation';

describe('validation helpers', () => {
  describe('isValidMbid', () => {
    it('accepts valid UUIDs and rejects traversal or garbage', () => {
      expect(isValidMbid('98e51301-f705-4c6d-a11e-07fa8874c483')).toBe(true);
      expect(isValidMbid('98E51301-F705-4C6D-A11E-07FA8874C483')).toBe(true);
      expect(isValidMbid('')).toBe(false);
      expect(isValidMbid('../../user/evil')).toBe(false);
      expect(isValidMbid('toString')).toBe(false);
      expect(isValidMbid(null)).toBe(false);
    });
  });

  describe('isValidShareId', () => {
    it('accepts nanoid-shaped IDs and rejects traversal/long/empty IDs', () => {
      expect(isValidShareId('huFEM5TtffDWduncUZV3m')).toBe(true);
      expect(isValidShareId('abc_123-XYZ')).toBe(true);
      expect(isValidShareId('')).toBe(false);
      expect(isValidShareId('../other')).toBe(false);
      expect(isValidShareId('a'.repeat(65))).toBe(false);
    });
  });

  describe('sanitizeUsername', () => {
    it('trims valid usernames and rejects whitespace, traversal, and control chars', () => {
      expect(sanitizeUsername('  paddez  ')).toEqual({
        ok: true,
        username: 'paddez',
      });
      expect(sanitizeUsername('   ')).toEqual({
        ok: false,
        message: 'Username is required.',
      });
      expect(sanitizeUsername('a')).toEqual({
        ok: false,
        message: 'Invalid username. Must be between 2 and 50 characters.',
      });
      expect(sanitizeUsername('..')).toEqual({
        ok: false,
        message: 'Invalid username.',
      });
      expect(sanitizeUsername('foo/bar')).toEqual({
        ok: false,
        message: 'Invalid username.',
      });
      expect(sanitizeUsername('foo\nbar')).toEqual({
        ok: false,
        message: 'Invalid username.',
      });
    });
  });

  describe('isAllowedCoverImageUrl / isAllowedDiscogsImageUrl', () => {
    it('allows trusted HTTPS cover hosts and rejects internal/arbitrary/http URLs', () => {
      expect(
        isAllowedCoverImageUrl(
          'https://archive.org/download/mbid-123/mbid-123-456_thumb500.jpg'
        )
      ).toBe(true);
      expect(
        isAllowedCoverImageUrl(
          'https://dn710609.ca.archive.org/0/items/mbid-123/cover.jpg'
        )
      ).toBe(true);
      expect(
        isAllowedCoverImageUrl(
          'https://coverartarchive.org/release/123/front-500'
        )
      ).toBe(true);
      expect(
        isAllowedDiscogsImageUrl('https://i.discogs.com/abc/cover.jpeg')
      ).toBe(true);

      expect(isAllowedDiscogsImageUrl('https://img.discogs.com/x.jpg')).toBe(
        false
      );
      expect(
        isAllowedCoverImageUrl('https://st.discogs.com/images/spacer.gif')
      ).toBe(false);
      expect(isAllowedCoverImageUrl('https://i.discogs.com/spacer.gif')).toBe(
        false
      );
      expect(isAllowedCoverImageUrl('http://169.254.169.254/latest')).toBe(
        false
      );
      expect(
        isAllowedCoverImageUrl('https://user:pass@archive.org/download/x.jpg')
      ).toBe(false);
      expect(isAllowedCoverImageUrl('https://archive.org:8443/x.jpg')).toBe(
        false
      );
      expect(isAllowedCoverImageUrl('https://evil.com/cover.jpg')).toBe(false);
    });
  });

  describe('isValidSpotifyUrl', () => {
    it('only accepts https://open.spotify.com URLs', () => {
      expect(isValidSpotifyUrl('https://open.spotify.com/album/123')).toBe(
        true
      );
      expect(isValidSpotifyUrl('http://open.spotify.com/album/123')).toBe(
        false
      );
      expect(isValidSpotifyUrl('javascript:alert(1)')).toBe(false);
      expect(isValidSpotifyUrl('https://evil.com/album/123')).toBe(false);
    });
  });

  describe('albumSpotifyKey & getOwnRecordValue', () => {
    it('keys by mbid when present and falls back to normalized unmapped key', () => {
      expect(
        albumSpotifyKey({
          mbid: 'mbid-1',
          name: 'Album',
          artist: { name: 'Artist' },
        })
      ).toBe('mbid-1');
      expect(
        albumSpotifyKey({
          mbid: '',
          name: '  Unmapped Album ',
          artist: { name: ' Artist Name ' },
        })
      ).toBe('unmapped:artist name::unmapped album');
    });

    it('ignores inherited Object.prototype keys like toString', () => {
      const map: Record<string, string | null> = {
        'mbid-1': 'https://open.spotify.com/album/1',
      };
      expect(getOwnRecordValue(map, 'mbid-1')).toBe(
        'https://open.spotify.com/album/1'
      );
      expect(getOwnRecordValue(map, 'toString')).toBeUndefined();
      expect(getOwnRecordValue(map, 'constructor')).toBeUndefined();
    });
  });
});
