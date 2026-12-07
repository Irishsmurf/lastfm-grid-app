'use client';

import { useState } from 'react';
import Image from 'next/image';

const PLACEHOLDER_SRC = '/placeholder-album.svg';

interface AlbumCoverImageProps {
  src: string;
  alt: string;
  sizes: string;
  className?: string;
  priority?: boolean;
  onLoad?: () => void;
}

/**
 * Renders an album cover via Next.js `<Image>` with automatic runtime fallback
 * to `/placeholder-album.svg` if the upstream cover host fails or times out.
 */
export function AlbumCoverImage({
  src,
  alt,
  sizes,
  className,
  priority,
  onLoad,
}: AlbumCoverImageProps) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const effectiveSrc = !src || failedSrc === src ? PLACEHOLDER_SRC : src;

  return (
    <Image
      src={effectiveSrc}
      alt={alt}
      fill
      sizes={sizes}
      className={className}
      priority={priority}
      onLoad={onLoad}
      onError={() => {
        if (effectiveSrc !== PLACEHOLDER_SRC) {
          setFailedSrc(src);
        }
      }}
    />
  );
}
