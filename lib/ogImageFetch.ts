import { isAllowedCoverImageUrl } from '@/lib/validation';

const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 3;
const USER_AGENT = 'LastfmGridApp/1.0 (+https://lastfm.paddez.com)';
const ALLOWED_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif']);

function hasValidMagicBytes(buf: Buffer, mime: string): boolean {
  if (mime === 'image/jpeg') {
    return (
      buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
    );
  }
  if (mime === 'image/png') {
    return (
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    );
  }
  if (mime === 'image/gif') {
    return (
      buf.length >= 6 &&
      buf[0] === 0x47 &&
      buf[1] === 0x49 &&
      buf[2] === 0x46 &&
      buf[3] === 0x38
    );
  }
  return false;
}

async function readBoundedBody(
  res: Response,
  maxBytes: number
): Promise<Buffer | null> {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    } catch {
      await reader.cancel().catch(() => {});
      return null;
    }

    return Buffer.concat(chunks, totalBytes);
  }

  const ab = await res.arrayBuffer();
  if (ab.byteLength > maxBytes) {
    return null;
  }
  return Buffer.from(ab);
}

/**
 * Fetches an external cover image safely for OG image embedding:
 * - Validates initial URL and every redirect target against the strict HTTPS cover-art allowlist
 * - Enforces MIME allowlist (`image/jpeg`, `image/png`, `image/gif`) + magic bytes
 * - Enforces a hard byte cap (`maxBytes`) to prevent memory exhaustion
 */
export async function fetchSafeOgImageDataUrl(
  rawUrl: string,
  opts: {
    timeoutMs?: number;
    maxBytes?: number;
    maxRedirects?: number;
  } = {}
): Promise<string | null> {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
  } = opts;

  if (!isAllowedCoverImageUrl(rawUrl)) {
    return null;
  }

  let currentUrl = rawUrl;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    try {
      const res = await fetch(currentUrl, {
        headers: {
          Accept: 'image/jpeg, image/png, image/gif',
          'User-Agent': USER_AGENT,
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers?.get?.('location');
        await res.body?.cancel?.().catch(() => {});
        if (!location || hop === maxRedirects) {
          return null;
        }
        let nextUrl: string;
        try {
          nextUrl = new URL(location, currentUrl).toString();
        } catch {
          return null;
        }
        if (!isAllowedCoverImageUrl(nextUrl)) {
          return null;
        }
        currentUrl = nextUrl;
        continue;
      }

      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        return null;
      }

      const rawContentType = res.headers?.get?.('content-type') ?? '';
      const mime = rawContentType.split(';')[0].trim().toLowerCase();
      if (!ALLOWED_MIMES.has(mime)) {
        await res.body?.cancel?.().catch(() => {});
        return null;
      }

      const contentLengthHeader = res.headers?.get?.('content-length');
      if (contentLengthHeader) {
        const declaredBytes = Number(contentLengthHeader);
        if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
          await res.body?.cancel?.().catch(() => {});
          return null;
        }
      }

      const buf = await readBoundedBody(res, maxBytes);
      if (!buf || buf.length === 0 || !hasValidMagicBytes(buf, mime)) {
        return null;
      }

      return `data:${mime};base64,${buf.toString('base64')}`;
    } catch {
      return null;
    }
  }

  return null;
}
