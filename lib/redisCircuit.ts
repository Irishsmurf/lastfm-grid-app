const REDIS_CIRCUIT_OPEN_MS = 15_000;

const globalForRedisCircuit = globalThis as unknown as {
  __redisCacheOpenUntil?: number;
};

export function isRedisCacheCircuitOpen(): boolean {
  const openUntil = globalForRedisCircuit.__redisCacheOpenUntil;
  return typeof openUntil === 'number' && Date.now() < openUntil;
}

export function recordRedisCacheFailure(): void {
  globalForRedisCircuit.__redisCacheOpenUntil =
    Date.now() + REDIS_CIRCUIT_OPEN_MS;
}

export function recordRedisCacheSuccess(): void {
  globalForRedisCircuit.__redisCacheOpenUntil = undefined;
}

export function resetRedisCircuitForTesting(): void {
  globalForRedisCircuit.__redisCacheOpenUntil = undefined;
}
