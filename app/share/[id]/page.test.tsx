import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import SharePageClient from './SharePageClient';
import { SharedGridData } from '@/lib/types';

// Mock next/image
jest.mock('next/image', () => ({
  __esModule: true,
  default: ({
    src,
    alt,
    priority,
  }: {
    src: string;
    alt: string;
    priority?: boolean;
  }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={alt} data-priority={priority ? 'true' : 'false'} />
  ),
}));

const mockFetch = jest.fn();
global.fetch = mockFetch;

const ALBUM_MBID_1 = '98e51301-f705-4c6d-a11e-07fa8874c483';
const ALBUM_MBID_2 = '1f7751cb-a4d2-43d8-acfb-22bb0ab629a9';
const ARTIST_MBID_A = 'e1194e66-e4f0-4351-9d26-ac95df530d0c';
const ARTIST_MBID_B = '96855c21-b832-4366-ba12-0d2330c36a86';

const mockSharedData: SharedGridData = {
  id: 'test-share-id',
  username: 'testuser',
  period: '7day',
  albums: [
    {
      name: 'Album 1',
      artist: { name: 'Artist A', mbid: ARTIST_MBID_A },
      imageUrl: 'https://archive.org/download/mbid-1/img1.jpg',
      mbid: ALBUM_MBID_1,
      mbidType: 'release-group',
      playcount: 10,
    },
    {
      name: 'Album 2',
      artist: { name: 'Artist B', mbid: ARTIST_MBID_B },
      imageUrl: 'https://archive.org/download/mbid-2/img2.jpg',
      mbid: ALBUM_MBID_2,
      mbidType: 'release',
      playcount: 5,
    },
  ],
  createdAt: new Date().toISOString(),
};

describe('SharePageClient', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders the grid from server-provided props and links release-group vs release properly', () => {
    render(
      <SharePageClient
        sharedData={mockSharedData}
        spotifyLinks={{}}
        periodLabel="Last Week"
      />
    );

    expect(
      screen.getByRole('heading', {
        name: new RegExp(`${mockSharedData.username}\\s*'s grid`),
      })
    ).toBeInTheDocument();
    expect(
      screen.getByText((content) => content.includes('Last Week'))
    ).toBeInTheDocument();

    expect(screen.getByText('Album 1').closest('a')).toHaveAttribute(
      'href',
      `https://musicbrainz.org/release-group/${ALBUM_MBID_1}`
    );
    expect(screen.getByText('Album 2').closest('a')).toHaveAttribute(
      'href',
      `https://musicbrainz.org/release/${ALBUM_MBID_2}`
    );
    expect(screen.getByText('Artist A').closest('a')).toHaveAttribute(
      'href',
      `https://musicbrainz.org/artist/${ARTIST_MBID_A}`
    );
  });

  it('renders plain text instead of broken MusicBrainz links when MBIDs are missing and guards prototype keys', () => {
    const unmapped: SharedGridData = {
      ...mockSharedData,
      albums: [
        {
          name: 'Unmapped Album',
          artist: { name: 'Unmapped Artist', mbid: '' },
          imageUrl: '',
          mbid: 'toString',
          playcount: 15,
        },
      ],
    };

    render(
      <SharePageClient
        sharedData={unmapped}
        spotifyLinks={{}}
        periodLabel="Last Week"
      />
    );

    expect(screen.getByText('Unmapped Album').closest('a')).toBeNull();
    expect(screen.getByText('Unmapped Artist').closest('a')).toBeNull();
    expect(screen.queryByAltText('Spotify Playable Cue')).toBeNull();
  });

  it('uses dynamic grid columns for 4x4 grids', () => {
    const sixteenAlbums: SharedGridData = {
      ...mockSharedData,
      albums: Array.from({ length: 16 }, (_, i) => ({
        name: `Album ${i + 1}`,
        artist: { name: `Artist ${i + 1}`, mbid: '' },
        imageUrl: '',
        mbid: '',
        playcount: i + 1,
      })),
    };

    render(
      <SharePageClient
        sharedData={sixteenAlbums}
        spotifyLinks={{}}
        periodLabel="Last Month"
      />
    );

    expect(screen.getByTestId('shared-album-grid')).toHaveStyle(
      'grid-template-columns: repeat(4, minmax(0, 1fr))'
    );
  });

  it('makes no network requests — the server already resolved everything', () => {
    render(
      <SharePageClient
        sharedData={mockSharedData}
        spotifyLinks={{ [ALBUM_MBID_1]: 'https://open.spotify.com/album/1' }}
        periodLabel="Last Week"
      />
    );

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('renders a Spotify link and cue only for albums that have one', () => {
    render(
      <SharePageClient
        sharedData={mockSharedData}
        spotifyLinks={{
          [ALBUM_MBID_1]: 'https://open.spotify.com/album/1',
          [ALBUM_MBID_2]: null,
        }}
        periodLabel="Last Week"
      />
    );

    const spotifyAnchors = screen
      .getAllByRole('link')
      .filter((a) => a.getAttribute('href')?.includes('open.spotify.com'));

    expect(spotifyAnchors).toHaveLength(1);
    expect(spotifyAnchors[0]).toHaveAttribute(
      'href',
      'https://open.spotify.com/album/1'
    );

    expect(screen.getAllByAltText('Spotify Playable Cue')).toHaveLength(1);
    expect(screen.getAllByAltText('Play on Spotify')).toHaveLength(1);
  });

  it('marks only the first album image as priority', () => {
    render(
      <SharePageClient
        sharedData={mockSharedData}
        spotifyLinks={{}}
        periodLabel="Last Week"
      />
    );

    const albumImages = screen
      .getAllByRole('img')
      .filter((img) => img.getAttribute('alt')?.includes(' by '));

    expect(albumImages).toHaveLength(2);
    expect(albumImages[0]).toHaveAttribute('data-priority', 'true');
    expect(albumImages[1]).toHaveAttribute('data-priority', 'false');
  });

  it('falls back to a local placeholder when album art is missing', () => {
    const withMissingArt: SharedGridData = {
      ...mockSharedData,
      albums: [{ ...mockSharedData.albums[0], imageUrl: '' }],
    };

    render(
      <SharePageClient
        sharedData={withMissingArt}
        spotifyLinks={{}}
        periodLabel="Last Week"
      />
    );

    expect(screen.getByAltText('Album 1 by Artist A')).toHaveAttribute(
      'src',
      '/placeholder-album.svg'
    );
  });
});
