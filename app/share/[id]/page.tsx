import { cache } from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { redis } from '@/lib/redis';
import { isValidShareId } from '@/lib/validation';
import type { SharedGridData } from '@/lib/types';
import { resolveSpotifyLinks } from '@/lib/spotifyService';
import { logger } from '@/utils/logger';
import SharePageClient from './SharePageClient';

const CTX = 'SharePage';

interface Props {
  params: Promise<{ id: string }>;
}

const PERIOD_LABELS: Record<string, string> = {
  '7day': 'Last Week',
  '1month': 'Last Month',
  '3month': 'Last 3 Months',
  '6month': 'Last 6 Months',
  '12month': 'Last Year',
  overall: 'Overall',
};

const getSharedGrid = cache(
  async (id: string): Promise<SharedGridData | null> => {
    if (!isValidShareId(id)) {
      return null;
    }

    // Let Redis transport/timeout errors throw so ISR does not cache a transient
    // outage as a 404 for 24 hours.
    const result = await redis.get(`share:${id}`);
    if (!result) return null;

    try {
      return JSON.parse(result) as SharedGridData;
    } catch (error) {
      logger.error(
        CTX,
        `Corrupt JSON for share:${id}: ${error instanceof Error ? error.message : String(error)}`
      );
      return null;
    }
  }
);

export function generateStaticParams() {
  return [];
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { id } = await params;

  let data: SharedGridData | null = null;
  try {
    data = await getSharedGrid(id);
  } catch {
    return {
      title: 'Shared Album Grid | ListenBrainz Album Collage Generator',
      description: 'View a shared ListenBrainz album collage.',
    };
  }

  if (!data) {
    return {
      title: 'Shared Album Grid | ListenBrainz Album Collage Generator',
      description: 'View a shared ListenBrainz album collage.',
    };
  }

  const periodLabel = PERIOD_LABELS[data.period] ?? data.period;
  const title = `${data.username}'s ${periodLabel} album grid`;
  const topAlbums = data.albums
    .slice(0, 5)
    .map((a) => `${a.name} by ${a.artist.name}`)
    .join(', ');
  const description = `Top albums: ${topAlbums}`;
  const url = `https://lastfm.paddez.com/share/${id}`;

  return {
    title,
    description,
    openGraph: {
      type: 'website',
      siteName: 'ListenBrainz Album Collage Generator',
      title,
      description,
      url,
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
    },
  };
}

// A share record is an immutable snapshot under a unique id, so the rendered page
// can be cached aggressively rather than regenerated per visitor.
export const revalidate = 86400;

export default async function SharedGridPage({ params }: Props) {
  const { id } = await params;
  const data = await getSharedGrid(id);

  if (!data) notFound();

  const { links, complete } = await resolveSpotifyLinks(data.albums, {
    deadlineMs: 2500,
  });
  const periodLabel = PERIOD_LABELS[data.period] ?? data.period;

  return (
    <SharePageClient
      sharedData={data}
      spotifyLinks={links}
      spotifyComplete={complete}
      periodLabel={periodLabel}
    />
  );
}
