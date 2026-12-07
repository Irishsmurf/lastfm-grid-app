'use client';

import { useState, useEffect } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { AlbumCoverImage } from '@/components/album-cover-image';
import { copyToClipboard } from '@/lib/clipboard';
import {
  albumSpotifyKey,
  getOwnRecordValue,
  isValidMbid,
  isValidSpotifyUrl,
} from '@/lib/validation';
import { Share2, Check } from 'lucide-react';
import type { SharedGridData, MinimizedAlbum } from '@/lib/types';

interface SpotifyLinks {
  [albumKey: string]: string | null;
}

interface SharePageClientProps {
  /**
   * Resolved server-side so the initial HTML arrives complete without a client
   * round-trip for the share record.
   */
  sharedData: SharedGridData;
  /** Spotify links resolved server-side, keyed by albumSpotifyKey(album). */
  spotifyLinks: SpotifyLinks;
  /** False only if SSR hit its resolution deadline; triggers bounded client fallback. */
  spotifyComplete?: boolean;
  /** Human-readable period label (e.g. "Last 3 Months"), resolved server-side. */
  periodLabel: string;
}

const SPOTIFY_FALLBACK_CONCURRENCY = 4;

export default function SharePageClient({
  sharedData,
  spotifyLinks: initialSpotifyLinks,
  spotifyComplete = true,
  periodLabel,
}: SharePageClientProps) {
  const [linkCopied, setLinkCopied] = useState(false);
  const [copyError, setCopyError] = useState('');
  const [spotifyLinks, setSpotifyLinks] =
    useState<SpotifyLinks>(initialSpotifyLinks);
  const [formattedDate, setFormattedDate] = useState(() =>
    new Date(sharedData.createdAt).toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'UTC',
    })
  );

  useEffect(() => {
    setFormattedDate(
      new Date(sharedData.createdAt).toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
    );
  }, [sharedData.createdAt]);

  useEffect(() => {
    if (spotifyComplete) return;

    const unresolved = sharedData.albums.filter((album) => {
      if (!album.name?.trim() || !album.artist?.name?.trim()) return false;
      const key = albumSpotifyKey(album);
      return getOwnRecordValue(spotifyLinks, key) === undefined;
    });
    if (unresolved.length === 0) return;

    let cancelled = false;
    const controller = new AbortController();
    let idx = 0;
    const resolved: Record<string, string | null> = {};

    const worker = async () => {
      while (idx < unresolved.length) {
        if (cancelled || controller.signal.aborted) return;
        const album = unresolved[idx++];
        const key = albumSpotifyKey(album);
        try {
          const response = await fetch(
            `/api/spotify-link?albumName=${encodeURIComponent(album.name)}&artistName=${encodeURIComponent(album.artist.name)}`,
            { signal: controller.signal }
          );
          if (!response.ok) {
            resolved[key] = null;
            continue;
          }
          const data = await response.json();
          resolved[key] = isValidSpotifyUrl(data?.spotifyUrl)
            ? data.spotifyUrl
            : null;
        } catch {
          resolved[key] = null;
        }
      }
    };

    Promise.all(
      Array.from(
        { length: Math.min(SPOTIFY_FALLBACK_CONCURRENCY, unresolved.length) },
        worker
      )
    ).then(() => {
      if (cancelled) return;
      setSpotifyLinks((prev) => ({ ...prev, ...resolved }));
    });

    return () => {
      cancelled = true;
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spotifyComplete, sharedData.albums]);

  const handleCopyLink = async () => {
    setCopyError('');
    const ok = await copyToClipboard(window.location.href);
    if (ok) {
      setLinkCopied(true);
      setTimeout(() => setLinkCopied(false), 2000);
    } else {
      setCopyError(`Copy failed. Share URL: ${window.location.href}`);
    }
  };

  const cols = Math.max(1, Math.ceil(Math.sqrt(sharedData.albums.length)));
  const desktopVw = Math.round(100 / cols);
  const mobileVw = Math.round(100 / Math.min(cols, 3));

  return (
    <div className="min-h-screen bg-background pb-16 px-4">
      <div className="max-w-4xl mx-auto pt-10">
        <span className="inline-flex items-center text-[11px] tracking-wide px-2.5 py-1 border border-primary text-primary mb-4">
          Shared grid
        </span>

        {/* Heading + metadata */}
        <div className="flex items-baseline justify-between flex-wrap gap-2.5 mb-5">
          <h1 className="text-3xl sm:text-4xl">
            <span className="text-brand-red">{sharedData.username}</span>
            {"'s grid"}
          </h1>
          <span className="text-sm text-muted-foreground">
            {periodLabel} · {sharedData.albums.length} albums · Generated{' '}
            <time dateTime={sharedData.createdAt} suppressHydrationWarning>
              {formattedDate}
            </time>
          </span>
        </div>
        <hr className="hr" />

        <div className="flex flex-col items-end mb-4">
          <Button
            variant="outline"
            size="sm"
            onClick={handleCopyLink}
            disabled={linkCopied}
            className="gap-2 h-8 text-xs"
          >
            {linkCopied ? (
              <Check className="h-3 w-3 text-brand-success" />
            ) : (
              <Share2 size={13} />
            )}
            {linkCopied ? 'Copied!' : 'Copy link'}
          </Button>
          {copyError && (
            <p className="text-brand-red text-xs mt-2">{copyError}</p>
          )}
        </div>

        {/* Album grid — tight mosaic, thin divider rules between tiles */}
        <div
          data-testid="shared-album-grid"
          className="grid gap-0.5"
          style={{
            gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
            backgroundColor: 'var(--color-divider)',
          }}
        >
          {sharedData.albums.map((album: MinimizedAlbum, index) => {
            const spotifyKey = albumSpotifyKey(album);
            const rawSpotifyUrl =
              getOwnRecordValue(spotifyLinks, spotifyKey) ??
              (album.mbid
                ? getOwnRecordValue(spotifyLinks, album.mbid)
                : undefined);
            const spotifyUrl = isValidSpotifyUrl(rawSpotifyUrl)
              ? rawSpotifyUrl
              : null;

            return (
              <div
                key={`${album.mbid || album.name}-${index}`}
                className="album-grid-cell flex flex-col bg-background"
              >
                <div className="aspect-square relative group album-hover-container overflow-hidden">
                  {spotifyUrl && (
                    <div className="absolute top-2 right-2 z-10 p-0.5 bg-black/20 rounded-sm flex items-center justify-center">
                      <Image
                        src="/spotify_icon.svg"
                        alt="Spotify Playable Cue"
                        width={24}
                        height={24}
                        className="w-6 h-6 opacity-75"
                      />
                    </div>
                  )}
                  <AlbumCoverImage
                    src={album.imageUrl}
                    alt={`${album.name} by ${album.artist.name}`}
                    sizes={`(max-width: 640px) ${mobileVw}vw, ${desktopVw}vw`}
                    className={`object-cover ${spotifyUrl ? 'group-hover:opacity-70' : ''}`}
                    priority={index === 0}
                  />
                  {spotifyUrl && (
                    <a
                      href={spotifyUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity duration-300"
                    >
                      <Image
                        src="/spotify_icon.svg"
                        alt="Play on Spotify"
                        width={64}
                        height={64}
                        className="w-16 h-16"
                      />
                    </a>
                  )}
                </div>
                <div className="pt-1.5 pb-1 min-w-0">
                  <p className="text-[11px] font-semibold truncate leading-tight">
                    {isValidMbid(album.mbid) ? (
                      <a
                        href={`https://musicbrainz.org/${album.mbidType === 'release-group' ? 'release-group' : 'release'}/${album.mbid}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="hover:underline"
                      >
                        {album.name}
                      </a>
                    ) : (
                      album.name
                    )}
                  </p>
                  <p className="text-[11px] text-muted-foreground truncate leading-tight">
                    {isValidMbid(album.artist.mbid) ? (
                      <a
                        href={`https://musicbrainz.org/artist/${album.artist.mbid}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="hover:underline"
                      >
                        {album.artist.name}
                      </a>
                    ) : (
                      album.artist.name
                    )}
                  </p>
                  <p className="text-[10px] text-muted-foreground/60 leading-tight">
                    {(Number(album.playcount) || 0).toLocaleString()} plays
                  </p>
                </div>
              </div>
            );
          })}
        </div>

        <div className="mt-9">
          <Button asChild>
            <Link href="/">Make Your Own Grid</Link>
          </Button>
        </div>
      </div>
    </div>
  );
}
