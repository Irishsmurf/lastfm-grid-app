import { timingSafeEqual } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { registry } from '@/lib/metrics';
import { logger } from '@/utils/logger';
import { NO_STORE } from '@/lib/config';

const CTX = 'MetricsAPI';

function isAuthorized(req: NextRequest, expectedToken: string): boolean {
  const authHeader = req.headers?.get?.('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const provided = authHeader.slice('Bearer '.length);
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

export async function GET(req: NextRequest) {
  const expectedToken = process.env.METRICS_AUTH_TOKEN?.trim();
  if (!expectedToken) {
    return NextResponse.json(
      { message: 'Not Found' },
      { status: 404, headers: NO_STORE }
    );
  }

  if (!isAuthorized(req, expectedToken)) {
    return NextResponse.json(
      { message: 'Unauthorized' },
      { status: 401, headers: NO_STORE }
    );
  }

  logger.info(CTX, 'Received request for metrics');
  const metrics = await registry.metrics();
  return new NextResponse(metrics, {
    status: 200,
    headers: {
      'Content-type': registry.contentType,
      ...NO_STORE,
    },
  });
}
