// app/page.tsx
'use client';

import { useState, useEffect, useRef } from 'react';
import Image from 'next/image';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Segmented } from '@/components/ui/segmented';
import { AlbumCoverImage } from '@/components/album-cover-image';
import { copyToClipboard } from '@/lib/clipboard';
import {
  albumSpotifyKey,
  getOwnRecordValue,
  isValidMbid,
  isValidSpotifyUrl,
} from '@/lib/validation';
import { FileImage, LayoutGrid, Share2, Check, Loader2 } from 'lucide-react';
import type { MinimizedAlbum } from '@/lib/minimizedLastfmService';
import { trackEvent } from '@/lib/analytics';
// Imported from the Firebase-free defaults module so the SDK stays off the initial bundle.
import { defaultRemoteConfig } from '@/lib/remoteConfigDefaults';

const STORAGE_USERNAME_KEY = 'listenbrainz_username';
const IMAGE_LOAD_TIMEOUT_MS = 8000;
const SPOTIFY_FALLBACK_CONCURRENCY = 4;

const timeRanges = {
  '7day': 'Last Week',
  '1month': 'Last Month',
  '3month': 'Last 3 Months',
  '6month': 'Last 6 Months',
  '12month': 'Last Year',
  overall: 'Overall',
};

interface Album {
  name: string;
  artist: Artist;
  imageUrl: string;
  mbid: string;
  mbidType?: 'release' | 'release-group';
  playcount: number;
}

interface Artist {
  name: string;
  url: string;
  mbid: string;
}

export default function Home() {
  const [username, setUsername] = useState('');
  const [timeRange, setTimeRange] = useState(
    defaultRemoteConfig.default_time_period
  );
  const [albums, setAlbums] = useState<Album[]>([]);
  const [fetchedMeta, setFetchedMeta] = useState<{
    username: string;
    timeRange: string;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [statsUnavailable, setStatsUnavailable] = useState(false);

  const [jpgImageCache, setJpgImageCache] = useState<{
    withLabels: string;
    withoutLabels: string;
  }>({ withLabels: '', withoutLabels: '' });
  const [jpgDimensions, setJpgDimensions] = useState<{
    width: number;
    height: number;
  }>({ width: 1800, height: 1800 });
  const [isJpgView, setIsJpgView] = useState<boolean>(false);
  const [viewPhase, setViewPhase] = useState<'idle' | 'out' | 'in'>('idle');
  const [isPreparingJpg, setIsPreparingJpg] = useState(false);
  const transitionTimeoutsRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const jpgGenIdRef = useRef(0);
  const userChangedRangeRef = useRef(false);

  const [fadeInStates, setFadeInStates] = useState<{ [key: number]: boolean }>(
    {}
  );
  const [spotifyLinks, setSpotifyLinks] = useState<
    Record<string, string | null>
  >({});
  const [isGridUpdating, setIsGridUpdating] = useState(false);
  const [showSpinner, setShowSpinner] = useState(false);
  const [sharedId, setSharedId] = useState<string | null>(null);
  const [isSharing, setIsSharing] = useState(false);
  const [shareCopied, setShareCopied] = useState(false);
  const [gridSize, setGridSize] = useState<9 | 16 | 25>(9);
  const [showAlbumLabels, setShowAlbumLabels] = useState(false);
  const [isGeneratingLabels, setIsGeneratingLabels] = useState(false);

  // FTUE States
  const [isFirstTimeUser, setIsFirstTimeUser] = useState(false);
  const [ftueEnabled, setFtueEnabled] = useState(
    defaultRemoteConfig.ftue_enabled
  );
  const [welcomeMessageVariant, setWelcomeMessageVariant] = useState(
    defaultRemoteConfig.welcome_message_variant
  );
  const [welcomeMessageTextShort, setWelcomeMessageTextShort] = useState(
    defaultRemoteConfig.welcome_message_text_short
  );
  const [welcomeMessageTextDetailed, setWelcomeMessageTextDetailed] = useState(
    defaultRemoteConfig.welcome_message_text_detailed
  );
  const [highlightInitialAction, setHighlightInitialAction] = useState(
    defaultRemoteConfig.highlight_initial_action
  );
  const [_prefillExampleUsername, setPrefillExampleUsername] = useState(
    defaultRemoteConfig.prefill_example_username
  );
  const [_exampleUsernameValue, setExampleUsernameValue] = useState(
    defaultRemoteConfig.example_username_value
  );

  // Combined useEffect for localStorage and FTUE logic
  useEffect(() => {
    const hasVisitedBefore = localStorage.getItem('has_visited_before');
    if (!hasVisitedBefore) {
      localStorage.setItem('has_visited_before', 'true');
      setIsFirstTimeUser(true);
    }

    const storedUsername = localStorage.getItem(STORAGE_USERNAME_KEY);
    if (storedUsername) {
      setUsername(storedUsername);
    }

    if (!hasVisitedBefore) {
      void (async () => {
        try {
          const { getRemoteConfigValue } = await import('@/lib/firebase');

          setFtueEnabled(getRemoteConfigValue('ftue_enabled').asBoolean());
          setWelcomeMessageVariant(
            getRemoteConfigValue('welcome_message_variant').asString()
          );
          setWelcomeMessageTextShort(
            getRemoteConfigValue('welcome_message_text_short').asString()
          );
          setWelcomeMessageTextDetailed(
            getRemoteConfigValue('welcome_message_text_detailed').asString()
          );
          setHighlightInitialAction(
            getRemoteConfigValue('highlight_initial_action').asString()
          );

          const shouldPrefill = getRemoteConfigValue(
            'prefill_example_username'
          ).asBoolean();
          setPrefillExampleUsername(shouldPrefill);
          const exampleUser = getRemoteConfigValue(
            'example_username_value'
          ).asString();
          setExampleUsernameValue(exampleUser);

          if (shouldPrefill && !storedUsername && exampleUser) {
            setUsername(exampleUser);
          }
        } catch (err) {
          console.error(
            'FTUE: Error getting remote config values for FTUE:',
            err
          );
        }
      })();
    }
  }, []);

  // Separate useEffect for Remote Config default_time_period
  useEffect(() => {
    const fetchDefaultTimePeriod = async () => {
      try {
        const { getRemoteConfigValue } = await import('@/lib/firebase');
        const remoteTimePeriodValue = getRemoteConfigValue(
          'default_time_period'
        );
        let remoteTimePeriod = remoteTimePeriodValue.asString();

        if (!remoteTimePeriod && defaultRemoteConfig.default_time_period) {
          remoteTimePeriod = defaultRemoteConfig.default_time_period;
        }

        if (userChangedRangeRef.current) {
          return;
        }

        if (remoteTimePeriod && remoteTimePeriod in timeRanges) {
          setTimeRange(remoteTimePeriod);
        } else {
          setTimeRange('1month');
        }
      } catch (err) {
        console.error(
          'Error fetching default time period from Remote Config (using lib):',
          err
        );
        if (!userChangedRangeRef.current) {
          setTimeRange(defaultRemoteConfig.default_time_period || '1month');
        }
      }
    };

    fetchDefaultTimePeriod();
  }, []);

  useEffect(() => {
    return () => {
      fetchAbortRef.current?.abort();
    };
  }, []);

  const fetchTopAlbums = async (
    periodOverride?: string | React.SyntheticEvent
  ) => {
    const activePeriod =
      typeof periodOverride === 'string' ? periodOverride : timeRange;

    jpgGenIdRef.current += 1;
    clearPendingTransitionTimers();
    setViewPhase('idle');
    setIsPreparingJpg(false);
    setIsJpgView(false);
    setJpgImageCache({ withLabels: '', withoutLabels: '' });

    const trimmedUsername = username.trim();
    if (!trimmedUsername) {
      setError('Please enter a username');
      setStatsUnavailable(false);
      return;
    }
    if (trimmedUsername !== username) {
      setUsername(trimmedUsername);
    }

    fetchAbortRef.current?.abort();
    const abortController = new AbortController();
    fetchAbortRef.current = abortController;

    setLoading(true);
    setIsGridUpdating(true);
    setError('');
    setStatsUnavailable(false);
    setSharedId(null);
    setShareCopied(false);

    try {
      const response = await fetch(
        `/api/albums?username=${encodeURIComponent(trimmedUsername)}&period=${activePeriod}&limit=${gridSize}`,
        { signal: abortController.signal }
      );

      if (!response.ok) {
        const errorData = await response
          .json()
          .catch(() => ({ message: 'Failed to parse error response' }));
        throw new Error(errorData.message || 'Failed to fetch albums');
      }

      const responseData = await response.json();

      if (responseData && Array.isArray(responseData.albums)) {
        const albumData: Album[] = responseData.albums
          .slice(0, gridSize)
          .map((apiAlbum: MinimizedAlbum) => ({
            name: apiAlbum.name,
            artist: {
              name: apiAlbum.artist.name,
              mbid: apiAlbum.artist.mbid,
              url: '',
            },
            imageUrl: apiAlbum.imageUrl,
            mbid: apiAlbum.mbid,
            ...(apiAlbum.mbidType ? { mbidType: apiAlbum.mbidType } : {}),
            playcount: apiAlbum.playcount,
          }));

        setSpotifyLinks(
          responseData.spotify && typeof responseData.spotify === 'object'
            ? responseData.spotify
            : {}
        );
        setAlbums(albumData);
        setSharedId(null);

        if (albumData.length > 0) {
          setFetchedMeta({
            username: trimmedUsername,
            timeRange: activePeriod,
          });
          trackEvent('generate_grid', {
            time_range: activePeriod,
            grid_size: gridSize,
          });
        } else {
          setFetchedMeta(null);
          if (responseData.reason === 'stats_unavailable') {
            setStatsUnavailable(true);
            setError('');
          } else {
            setError('No albums found for this user and period.');
          }
        }
      } else {
        console.error('Invalid API response structure', responseData);
        throw new Error('Invalid API response structure.');
      }

      localStorage.setItem(STORAGE_USERNAME_KEY, trimmedUsername);
      setIsGridUpdating(false);
    } catch (err: Error | unknown) {
      if (abortController.signal.aborted) {
        return;
      }
      console.error('An error occurred: ', err);
      if (err instanceof Error) {
        setError(err.message);
      } else {
        setError('An unknown error occurred. Please check the console.');
        console.error('Unknown error details:', err);
      }
      trackEvent('generate_grid_failed', {
        time_range: activePeriod,
        error_reason: err instanceof Error ? err.message : 'unknown_error',
      });
      setFetchedMeta(null);
      setSharedId(null);
      setAlbums([]);
    } finally {
      if (fetchAbortRef.current === abortController) {
        setLoading(false);
        setIsGridUpdating(false);
      }
    }
  };

  const generateImage = async (withLabels?: boolean): Promise<boolean> => {
    if (albums.length === 0) return false;
    const genId = ++jpgGenIdRef.current;
    const labelsEnabled = withLabels ?? showAlbumLabels;

    const cols = Math.ceil(Math.sqrt(albums.length));
    const rows = Math.ceil(albums.length / cols);
    const canvasSize = 1800;
    const cellSize = canvasSize / cols;
    const canvasHeight = Math.round(cellSize * rows);

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;

    canvas.width = canvasSize;
    canvas.height = canvasHeight;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const loadImage = (url: string): Promise<HTMLImageElement> => {
      return new Promise((resolve, reject) => {
        let settled = false;
        const finishResolve = (el: HTMLImageElement) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutId);
          resolve(el);
        };
        const finishReject = (err: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutId);
          reject(err);
        };

        const loadPlaceholder = () => {
          if (settled) return;
          const fallbackImg = document.createElement('img');
          fallbackImg.onload = () => finishResolve(fallbackImg);
          fallbackImg.onerror = () =>
            finishReject(new Error('Failed to load placeholder image'));
          fallbackImg.src = '/placeholder-album.svg';
        };

        const timeoutId = setTimeout(loadPlaceholder, IMAGE_LOAD_TIMEOUT_MS);

        if (!url) {
          loadPlaceholder();
          return;
        }

        let isDiscogsHost = false;
        try {
          isDiscogsHost = new URL(url).hostname === 'i.discogs.com';
        } catch {
          // Ignore URL parse error; handle below.
        }

        if (isDiscogsHost) {
          const proxyImg = document.createElement('img');
          proxyImg.onload = () => finishResolve(proxyImg);
          proxyImg.onerror = loadPlaceholder;
          proxyImg.src = `/_next/image?url=${encodeURIComponent(url)}&w=640&q=75`;
          return;
        }

        const img = document.createElement('img');
        img.crossOrigin = 'anonymous';
        img.onload = () => finishResolve(img);
        img.onerror = () => {
          if (settled) return;
          if (/^https?:\/\//i.test(url)) {
            const proxyImg = document.createElement('img');
            proxyImg.onload = () => finishResolve(proxyImg);
            proxyImg.onerror = loadPlaceholder;
            proxyImg.src = `/_next/image?url=${encodeURIComponent(url)}&w=640&q=75`;
          } else {
            loadPlaceholder();
          }
        };
        img.src = url;
      });
    };

    const truncateText = (
      text: string | undefined | null,
      font: string,
      maxWidth: number
    ) => {
      if (!text) return '';
      ctx.font = font;
      if (ctx.measureText(text).width <= maxWidth) return text;
      let truncated = text;
      while (
        truncated.length > 0 &&
        ctx.measureText(truncated + '...').width > maxWidth
      ) {
        truncated = truncated.slice(0, -1);
      }
      return truncated + '...';
    };

    try {
      const loadedImages = await Promise.all(
        albums.map((album) =>
          loadImage(album.imageUrl).catch(() => null as HTMLImageElement | null)
        )
      );

      if (jpgGenIdRef.current !== genId) {
        return false;
      }

      for (let i = 0; i < albums.length; i++) {
        const x = (i % cols) * cellSize;
        const y = Math.floor(i / cols) * cellSize;

        try {
          const img = loadedImages[i];
          if (!img) throw new Error(`Image unavailable for ${albums[i].name}`);
          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
            const sSize = Math.min(img.naturalWidth, img.naturalHeight);
            const sx = (img.naturalWidth - sSize) / 2;
            const sy = (img.naturalHeight - sSize) / 2;
            ctx.drawImage(img, sx, sy, sSize, sSize, x, y, cellSize, cellSize);
          } else {
            ctx.drawImage(img, x, y, cellSize, cellSize);
          }
        } catch (err) {
          console.log('Image failed to load: ', err);
          ctx.fillStyle = '#f0f0f0';
          ctx.fillRect(x, y, cellSize, cellSize);
          ctx.fillStyle = '#666666';
          ctx.font = '14px Archivo, sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText(
            'Image not available',
            x + cellSize / 2,
            y + cellSize / 2
          );
        }

        if (labelsEnabled) {
          const padding = Math.max(8, Math.round(cellSize * 0.02));
          const albumFontSize = Math.max(10, Math.round(cellSize / 24));
          const artistFontSize = Math.max(9, Math.round(cellSize / 28));
          const barHeight = albumFontSize + artistFontSize + padding * 3;

          ctx.fillStyle = 'rgba(0, 0, 0, 0.65)';
          ctx.fillRect(x, y + cellSize - barHeight, cellSize, barHeight);

          ctx.textAlign = 'left';
          const maxTextWidth = cellSize - padding * 2;

          const albumFont = `bold ${albumFontSize}px Archivo, sans-serif`;
          const artistFont = `${artistFontSize}px Archivo, sans-serif`;

          ctx.fillStyle = '#FFFFFF';
          ctx.font = albumFont;
          ctx.fillText(
            truncateText(albums[i].name, albumFont, maxTextWidth),
            x + padding,
            y + cellSize - barHeight + albumFontSize + padding * 0.85
          );

          ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
          ctx.font = artistFont;
          ctx.fillText(
            truncateText(albums[i].artist.name, artistFont, maxTextWidth),
            x + padding,
            y + cellSize - padding * 0.9
          );
        }
      }

      const imageURL = canvas.toDataURL('image/jpeg', 0.95);
      if (jpgGenIdRef.current !== genId) {
        return false;
      }

      setJpgDimensions({ width: canvas.width, height: canvas.height });
      setJpgImageCache((prev) => ({
        ...prev,
        [labelsEnabled ? 'withLabels' : 'withoutLabels']: imageURL,
      }));
      return true;
    } catch (err) {
      console.error('Error generating image:', err);
      setError('Error generating image. Please try again.');
      return false;
    }
  };

  const handleImageLoad = (index: number) => {
    setFadeInStates((prev) => ({ ...prev, [index]: true }));
  };

  useEffect(() => {
    if (albums.length === 0) {
      setFadeInStates({});
      return;
    }

    const initialFadeInStates = albums.reduce(
      (acc, _, index) => {
        acc[index] = false;
        return acc;
      },
      {} as { [key: number]: boolean }
    );
    setFadeInStates(initialFadeInStates);

    const timer = setTimeout(() => {
      const activeFadeInStates = albums.reduce(
        (acc, _, index) => {
          acc[index] = true;
          return acc;
        },
        {} as { [key: number]: boolean }
      );
      setFadeInStates(activeFadeInStates);
    }, 20);

    return () => clearTimeout(timer);
  }, [albums]);

  const clearPendingTransitionTimers = () => {
    transitionTimeoutsRef.current.forEach(clearTimeout);
    transitionTimeoutsRef.current = [];
  };

  useEffect(() => clearPendingTransitionTimers, []);

  // Bounded client-side fallback for any albums unresolved within the server's
  // Spotify deadline (or skipped due to transient Spotify errors).
  useEffect(() => {
    if (albums.length === 0) return;

    const unresolved = albums.filter((album) => {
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
  }, [albums]);

  useEffect(() => {
    let timer: NodeJS.Timeout;
    if (isGridUpdating) {
      timer = setTimeout(() => {
        setShowSpinner(true);
      }, 500);
    } else {
      setShowSpinner(false);
    }
    return () => clearTimeout(timer);
  }, [isGridUpdating]);

  const handleShareGrid = async () => {
    if (albums.length === 0 || isSharing) return;

    const shareUsername = fetchedMeta?.username || username.trim();
    const sharePeriod = fetchedMeta?.timeRange || timeRange;

    let id = sharedId;

    if (!id) {
      setIsSharing(true);
      try {
        const response = await fetch('/api/share', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: shareUsername,
            period: sharePeriod,
            albums: albums.map((album) => ({
              name: album.name,
              artist: { name: album.artist.name, mbid: album.artist.mbid },
              imageUrl: album.imageUrl,
              mbid: album.mbid,
              ...(album.mbidType ? { mbidType: album.mbidType } : {}),
              playcount: album.playcount,
            })),
          }),
        });

        if (!response.ok) throw new Error(`Share failed: ${response.status}`);

        const data = await response.json();
        if (typeof data.sharedId !== 'string') {
          throw new Error('Share response did not include an id');
        }

        id = data.sharedId;
        setSharedId(id);
      } catch (err) {
        console.error('Failed to create share link:', err);
        setError('Could not create a share link. Please try again.');
        return;
      } finally {
        setIsSharing(false);
      }
    }

    if (!id) return;

    const url = window.location.origin + '/share/' + id;
    const copied = await copyToClipboard(url);

    if (copied) {
      setShareCopied(true);
      trackEvent('share_grid', { shared_id: id });
      setTimeout(() => setShareCopied(false), 2000);
    } else {
      console.error('Failed to copy share link to clipboard');
      setError(`Copy failed. Your share link: ${url}`);
    }
  };

  const VIEW_SWAP_OUT_MS = 200;
  const VIEW_SWAP_IN_MS = 280;

  const handleToggleView = () => {
    if (viewPhase !== 'idle' || isPreparingJpg || isGeneratingLabels) return;

    trackEvent('view_toggle', { direction: isJpgView ? 'to_grid' : 'to_jpg' });

    const reduceMotion = window.matchMedia(
      '(prefers-reduced-motion: reduce)'
    ).matches;

    const runOut = (after: () => void) => {
      if (reduceMotion) {
        after();
        return;
      }
      setViewPhase('out');
      transitionTimeoutsRef.current.push(setTimeout(after, VIEW_SWAP_OUT_MS));
    };

    const runIn = () => {
      if (reduceMotion) {
        setViewPhase('idle');
        return;
      }
      setViewPhase('in');
      transitionTimeoutsRef.current.push(
        setTimeout(() => setViewPhase('idle'), VIEW_SWAP_IN_MS)
      );
    };

    if (isJpgView) {
      runOut(() => {
        jpgGenIdRef.current += 1;
        setIsJpgView(false);
        setJpgImageCache({ withLabels: '', withoutLabels: '' });
        runIn();
      });
    } else {
      setIsPreparingJpg(true);
      generateImage().then((succeeded) => {
        setIsPreparingJpg(false);
        if (!succeeded) return;
        runOut(() => {
          setIsJpgView(true);
          runIn();
        });
      });
    }
  };

  const displayUsername = fetchedMeta?.username ?? username;
  const displayTimeRange = fetchedMeta?.timeRange ?? timeRange;
  const gridCols = Math.max(1, Math.ceil(Math.sqrt(albums.length)));

  return (
    <div className="min-h-screen bg-background pb-16 px-4">
      <div className="max-w-4xl mx-auto">
        {/* Hero */}
        <header className="pt-10 pb-0 text-center">
          <div className="flex justify-center mb-5">
            <Image
              src="/logo.svg"
              alt="ListenBrainz Album Collage logo"
              width={72}
              height={72}
              priority
            />
          </div>
          <h1 className="font-archivo font-black uppercase tracking-tight leading-none text-5xl sm:text-6xl lg:text-[5.5rem]">
            ListenBrainz Album <span className="text-brand-red">Collage</span>
          </h1>
          <p className="mt-4 text-xs tracking-[0.18em] uppercase text-muted-foreground font-medium">
            Your listening history · your art
          </p>
        </header>
        <hr className="hr" />

        {/* FTUE Welcome Message */}
        {isFirstTimeUser && ftueEnabled && welcomeMessageVariant !== 'none' && (
          <div className="mt-6 rounded border border-border bg-secondary/50 px-5 py-4">
            <p className="text-center text-sm">
              {welcomeMessageVariant === 'short_intro' &&
                welcomeMessageTextShort}
              {welcomeMessageVariant === 'detailed_guide' &&
                welcomeMessageTextDetailed}
            </p>
          </div>
        )}

        {/* Form strip — editorial band between horizontal rules */}
        <div className="border-y-2 border-border mt-8 py-5">
          <div className="flex flex-col md:flex-row gap-3 items-end md:items-center flex-wrap">
            <Input
              type="text"
              placeholder="ListenBrainz Username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !loading &&
                  !e.nativeEvent.isComposing
                ) {
                  fetchTopAlbums();
                }
              }}
              className={cn(
                'flex-1 h-10',
                isFirstTimeUser &&
                  ftueEnabled &&
                  highlightInitialAction === 'username_input' &&
                  'animate-pulse border-2 border-brand-red ring-2 ring-brand-red/30'
              )}
            />
            <Select
              value={timeRange}
              onValueChange={(value) => {
                userChangedRangeRef.current = true;
                setTimeRange(value);
              }}
            >
              <SelectTrigger className="w-full md:w-[175px] h-10">
                <SelectValue placeholder="Select time range" />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(timeRanges).map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Segmented
              name="gridSize"
              value={String(gridSize)}
              onChange={(v) => setGridSize(Number(v) as 9 | 16 | 25)}
              options={[
                { value: '9', label: '3×3' },
                { value: '16', label: '4×4' },
                { value: '25', label: '5×5' },
              ]}
              className="h-10"
            />
            <Button
              onClick={fetchTopAlbums}
              disabled={loading}
              className={cn(
                'w-full md:w-auto h-10 px-6',
                isFirstTimeUser &&
                  ftueEnabled &&
                  highlightInitialAction === 'generate_button' &&
                  'animate-pulse border-2 border-brand-red ring-2 ring-brand-red/30'
              )}
            >
              {loading ? 'Loading...' : 'Generate Grid'}
            </Button>
          </div>
          {error && <p className="text-brand-red text-sm mt-3">{error}</p>}
          {statsUnavailable && albums.length === 0 && (
            <div className="mt-4 rounded border border-border bg-secondary/50 p-4 text-sm">
              <p className="font-medium">
                ListenBrainz has not calculated stats for this user and period
                yet.
              </p>
              <p className="text-muted-foreground mt-1">
                Quarterly and half-yearly charts are often unavailable on
                ListenBrainz. Try one of these windows instead:
              </p>
              <div className="flex flex-wrap gap-2 mt-3">
                {(
                  [
                    ['1month', 'Last Month'],
                    ['12month', 'Last Year'],
                    ['overall', 'Overall'],
                  ] as const
                ).map(([periodKey, label]) => (
                  <Button
                    key={periodKey}
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      userChangedRangeRef.current = true;
                      setTimeRange(periodKey);
                      void fetchTopAlbums(periodKey);
                    }}
                  >
                    {label}
                  </Button>
                ))}
              </div>
            </div>
          )}
        </div>

        {showSpinner && (
          <div
            data-testid="loading-spinner"
            className="fixed inset-0 flex items-center justify-center bg-black/30 z-50"
          >
            <div
              style={{
                border: '4px solid rgba(0, 0, 0, 0.1)',
                width: '36px',
                height: '36px',
                borderRadius: '50%',
                borderLeftColor: '#d51007',
                animation: 'spin 1s ease infinite',
              }}
            />
          </div>
        )}

        {albums.length > 0 && (
          <>
            {/* Results header: context + actions */}
            <div className="flex items-center justify-between mt-8 mb-3">
              <p className="text-sm">
                <span className="font-semibold text-brand-red">
                  {displayUsername}
                </span>
                <span className="text-muted-foreground">
                  {' · '}
                  {timeRanges[displayTimeRange as keyof typeof timeRanges]}
                </span>
              </p>
              <div className="flex gap-2">
                {albums.length > 0 && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleShareGrid}
                    disabled={shareCopied || isSharing}
                    className="gap-1.5 h-8 text-xs"
                  >
                    {shareCopied ? (
                      <Check className="h-3 w-3 text-brand-success" />
                    ) : (
                      <Share2 size={13} />
                    )}
                    {shareCopied
                      ? 'Copied!'
                      : isSharing
                        ? 'Creating link…'
                        : 'Share Grid'}
                  </Button>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  onClick={async () => {
                    const prev = showAlbumLabels;
                    const next = !prev;
                    setShowAlbumLabels(next);
                    const cached = next
                      ? jpgImageCache.withLabels
                      : jpgImageCache.withoutLabels;
                    if (!cached) {
                      setIsGeneratingLabels(true);
                      try {
                        const ok = await generateImage(next);
                        if (!ok) {
                          setShowAlbumLabels(prev);
                        }
                      } finally {
                        setIsGeneratingLabels(false);
                      }
                    }
                  }}
                  disabled={isGeneratingLabels || !isJpgView}
                  aria-hidden={!isJpgView}
                  tabIndex={isJpgView ? undefined : -1}
                  className={cn(
                    'gap-1.5 h-8 text-xs min-w-[5.5rem] transition-opacity duration-200',
                    !isJpgView
                      ? 'opacity-0 disabled:opacity-0 pointer-events-none'
                      : 'opacity-100',
                    showAlbumLabels &&
                      'border-brand-red text-brand-red hover:text-brand-red-dark'
                  )}
                >
                  {isGeneratingLabels ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : showAlbumLabels ? (
                    'Labels On'
                  ) : (
                    'Labels Off'
                  )}
                </Button>
                <Button
                  size="sm"
                  onClick={handleToggleView}
                  disabled={
                    viewPhase !== 'idle' || isPreparingJpg || isGeneratingLabels
                  }
                  className="gap-1.5 h-8 text-xs min-w-[8.5rem] justify-center"
                >
                  {isPreparingJpg ? (
                    <>
                      <Loader2 className="h-3 w-3 animate-spin" />
                      Converting...
                    </>
                  ) : isJpgView ? (
                    <>
                      <LayoutGrid size={13} />
                      Revert to Grid
                    </>
                  ) : (
                    <>
                      <FileImage size={13} />
                      Convert to JPG
                    </>
                  )}
                </Button>
              </div>
            </div>

            <div
              className={cn(
                viewPhase === 'out' && 'view-swap-out',
                viewPhase === 'in' && 'view-swap-in'
              )}
            >
              {isJpgView &&
              (showAlbumLabels
                ? jpgImageCache.withLabels || jpgImageCache.withoutLabels
                : jpgImageCache.withoutLabels || jpgImageCache.withLabels) ? (
                <Image
                  src={
                    showAlbumLabels
                      ? jpgImageCache.withLabels || jpgImageCache.withoutLabels
                      : jpgImageCache.withoutLabels || jpgImageCache.withLabels
                  }
                  alt="Album Grid JPG"
                  width={jpgDimensions.width}
                  height={jpgDimensions.height}
                  className="w-full h-auto rounded shadow-lg"
                  priority
                />
              ) : (
                <div
                  data-testid="album-grid-container"
                  className={`grid gap-0.5 ${isGridUpdating ? 'grid-fade-out-active' : ''}`}
                  style={{
                    gridTemplateColumns: `repeat(${gridCols}, minmax(0, 1fr))`,
                    backgroundColor: 'var(--color-divider)',
                  }}
                >
                  {albums.map((album, index) => {
                    const spotifyKey = albumSpotifyKey(album);
                    const rawSpotifyUrl = getOwnRecordValue(
                      spotifyLinks,
                      spotifyKey
                    );
                    const currentSpotifyUrl = isValidSpotifyUrl(rawSpotifyUrl)
                      ? rawSpotifyUrl
                      : null;
                    const showCue = !!currentSpotifyUrl;

                    return (
                      <div
                        key={`${album.mbid || album.name}-${index}`}
                        className="album-grid-cell flex flex-col bg-background"
                      >
                        <div className="aspect-square relative group album-hover-container overflow-hidden">
                          <AlbumCoverImage
                            src={album.imageUrl}
                            alt={`${album.name} by ${album.artist.name}`}
                            className={`object-cover ${currentSpotifyUrl ? 'group-hover:opacity-70' : ''} ${fadeInStates[index] ? 'image-fade-enter-active' : 'image-fade-enter'}`}
                            sizes="(max-width: 768px) 50vw, 300px"
                            onLoad={() => handleImageLoad(index)}
                          />
                          {showCue && (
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
                          {currentSpotifyUrl && (
                            <a
                              href={currentSpotifyUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={() =>
                                trackEvent('spotify_link_click', {})
                              }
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
                          <p className="text-[11px] text-muted-foreground/60 leading-tight">
                            {(Number(album.playcount) || 0).toLocaleString()}{' '}
                            plays
                          </p>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
