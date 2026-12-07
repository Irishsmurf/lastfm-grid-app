import Redis from 'ioredis';
import { logger } from '@/utils/logger';

/**
 * Held on globalThis so dev HMR and separately-bundled route handlers reuse one
 * client instead of opening a new connection per module copy.
 */
const globalForRedis = globalThis as unknown as { __redis?: Redis };

function createUnavailableClient(): Redis {
  const fail = () => Promise.reject(new Error('REDIS_URL is not configured'));
  return {
    get: fail,
    mget: fail,
    set: fail,
    setex: fail,
    del: fail,
    ping: fail,
    incr: fail,
    expire: fail,
    on: () => undefined,
    once: () => undefined,
    off: () => undefined,
    disconnect: () => undefined,
  } as unknown as Redis;
}

function createClient(): Redis {
  const rawUrl = process.env.REDIS_URL?.trim();
  if (!rawUrl) {
    logger.error(
      'Redis',
      'REDIS_URL is not configured; Redis operations will fail fast.'
    );
    return createUnavailableClient();
  }

  const client = new Redis(rawUrl, {
    // Without this, importing this module opens a socket immediately — including
    // in build-time static generation workers that never issue a command, and in
    // every cold-started lambda whether or not the request touches Redis.
    lazyConnect: true,

    // socketTimeout sits below commandTimeout so half-open sockets left behind
    // by serverless freeze/thaw are torn down and reconnected cleanly rather
    // than blackholing every command for commandTimeout indefinitely.
    socketTimeout: 1000,
    connectTimeout: 1500,
    commandTimeout: 2000,
    maxRetriesPerRequest: 2,

    // Left enabled so commands issued during initial connect / brief reconnect
    // queue instead of rejecting cold-start calls prematurely.
    enableOfflineQueue: true,
    enableReadyCheck: false,
    keepAlive: 30000,

    retryStrategy: (times: number) => Math.min(times * 100, 2000),
  });

  client.on('error', (err: Error) => {
    const detail = err.message || String(err);
    const code = (err as NodeJS.ErrnoException).code;
    logger.error(
      'Redis',
      `Connection error${code ? ` (${code})` : ''}: ${detail}`
    );
  });

  client.on('reconnecting', () => {
    logger.warn('Redis', 'Reconnecting to Redis...');
  });

  return client;
}

const redis = globalForRedis.__redis ?? createClient();

if (!globalForRedis.__redis) {
  globalForRedis.__redis = redis;
}

export { redis };
