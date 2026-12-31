import { loadConfig } from './config.js';
import { createCache } from './cache.js';
import { RateLimiter } from './rate-limit.js';
import { createScraplingFetcher } from './fetchers.js';
import { createService } from './service.js';

export function createRuntime(env = process.env, overrides = {}) {
  const config = { ...loadConfig(env), ...(overrides.config || {}) };
  const cache = overrides.cache || createCache(config.dataDir);
  const limiter =
    overrides.limiter ||
    new RateLimiter({
      statePath: config.statePath,
      lockPath: config.lockPath,
      minIntervalMs: config.minIntervalMs,
      cooldownMs: config.cooldownMs,
      lockTimeoutMs: config.lockTimeoutMs,
      lockStaleMs: config.lockStaleMs,
    });
  const fetchers = overrides.fetchers || {
    stealthy: createScraplingFetcher(config, { mode: 'stealthy' }),
    http: createScraplingFetcher(config, { mode: 'http' }),
  };
  const service =
    overrides.service ||
    createService({
      config,
      cache,
      limiter,
      fetchers,
      clock: overrides.clock,
      logger: overrides.logger ?? { warn: (message) => console.error(message) },
    });
  return { config, cache, limiter, fetchers, service };
}
