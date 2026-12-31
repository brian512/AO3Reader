/**
 * Read orchestration: cache lookup -> file lock -> rate slot -> fetch -> parse
 * -> cache save. A cache hit never waits on or touches the rate limiter.
 */
import { AppError, toAppError } from './errors.js';
import { parseWorkRef } from './url.js';
import { parseWorkHtml } from './parser.js';
import { detectHtmlBlock } from './fetchers.js';
import { APP_VERSION, FETCH_MODES, resolveScraplingPython } from './config.js';

const FALLBACKABLE = new Set(['SCRAPLING_FAILED']);

export function createService({ config, cache, limiter, fetchers, clock = () => new Date(), logger = null }) {
  const stealthyFetcher = fetchers.stealthy;
  const httpFetcher = fetchers.http;

  function availableChannels(mode) {
    if (mode === 'stealthy') return ['stealthy'];
    if (mode === 'http') return ['http'];
    // auto: stealthy Scrapling browser first, HTTP TLS-impersonation fallback.
    // SCRAPLING_UNAVAILABLE (runtime missing) is not fallbackable because both
    // channels need Scrapling; SCRAPLING_FAILED falls back after a full slot.
    if (stealthyFetcher && httpFetcher) return ['stealthy', 'http'];
    if (stealthyFetcher) return ['stealthy'];
    if (httpFetcher) return ['http'];
    return [];
  }

  async function loadCached(workId) {
    const cached = await cache.get(workId);
    if (!cached) return null;
    return { ...cached.meta, content: cached.content };
  }

  async function ensureWork(input, { refresh = false, via = null } = {}) {
    const ref = parseWorkRef(input);
    const mode = via || config.fetchMode || 'auto';
    if (!FETCH_MODES.includes(mode)) {
      throw new AppError(
        'INVALID_ARGUMENT',
        `Fetch mode must be ${FETCH_MODES.join(', ')}, got "${mode}"`,
      );
    }

    if (!refresh) {
      const cached = await loadCached(ref.workId);
      if (cached) {
        return { work: cached, fromCache: true, fetchedVia: 'cache', fallback: false };
      }
    }

    return limiter.withLock(async () => {
      if (!refresh) {
        const cached = await loadCached(ref.workId);
        if (cached) {
          return { work: cached, fromCache: true, fetchedVia: 'cache', fallback: false };
        }
      }

      const channels = availableChannels(mode);
      if (!channels.length) {
        throw new AppError('SCRAPLING_UNAVAILABLE', 'No fetch channel is configured.');
      }

      let lastError = null;
      for (let index = 0; index < channels.length; index += 1) {
        const channelName = channels[index];
        const fetcher = channelName === 'stealthy' ? stealthyFetcher : httpFetcher;
        await limiter.waitForSlot({ via: channelName });
        try {
          const fetched = await fetcher.fetch(ref.canonicalUrl);

          const block = detectHtmlBlock(fetched.html);
          if (block === 'RATE_LIMITED') {
            throw new AppError('RATE_LIMITED', 'AO3 returned a robot/rate-limit page.');
          }
          if (block === 'PLATFORM_BLOCKED') {
            throw new AppError('PLATFORM_BLOCKED', 'AO3/Cloudflare returned a challenge page.');
          }

          const parsed = parseWorkHtml(fetched.html, { workId: ref.workId });
          const fetchedAt = clock().toISOString();
          const meta = {
            schemaVersion: 1,
            ...parsed.meta,
            workId: ref.workId,
            url: ref.sourceUrl,
            canonicalUrl: ref.canonicalUrl,
            fetchedAt,
            fetchedVia: channelName,
            fallback: index > 0,
            fetchedUrl: fetched.finalUrl || ref.canonicalUrl,
          };
          const saved = await cache.save(meta, parsed.contentMarkdown);
          await limiter.recordOutcome({ via: channelName, outcome: 'ok' });
          return {
            work: { ...saved, content: parsed.contentMarkdown },
            fromCache: false,
            fetchedVia: channelName,
            fallback: index > 0,
          };
        } catch (error) {
          const appError = toAppError(error);
          if (appError.code === 'RATE_LIMITED' || appError.code === 'PLATFORM_BLOCKED') {
            await limiter.recordOutcome({
              via: channelName,
              outcome: appError.code === 'RATE_LIMITED' ? 'rate_limited' : 'blocked',
              code: appError.code,
              retryAfterMs: appError.retryAfterMs,
            });
            throw appError;
          }
          await limiter.recordOutcome({
            via: channelName,
            outcome:
              appError.code === 'SCRAPLING_UNAVAILABLE' ? 'channel_unavailable' : 'error',
            code: appError.code,
          });
          const canFallback =
            mode === 'auto' &&
            channelName === 'stealthy' &&
            index < channels.length - 1 &&
            FALLBACKABLE.has(appError.code);
          if (canFallback) {
            lastError = appError;
            logger?.warn?.(
              `[ao3r] ${channelName} channel failed (${appError.code}: ${appError.message}); waiting one rate slot before falling back to http`,
            );
            continue;
          }
          throw appError;
        }
      }
      throw lastError || new AppError('UPSTREAM_ERROR', 'All fetch channels failed.');
    });
  }

  async function getWork(workId) {
    const cached = await cache.get(workId);
    if (!cached) return null;
    return { ...cached.meta, content: cached.content };
  }

  async function listWorks() {
    return cache.list();
  }

  async function readContent(workId) {
    const cached = await cache.get(workId);
    return cached ? cached.content : null;
  }

  async function status() {
    const limiterStatus = await limiter.status();
    const works = await cache.list();
    return {
      app: APP_VERSION,
      dataDir: config.dataDir,
      fetchMode: config.fetchMode,
      worksCount: works.length,
      limiter: limiterStatus,
      channels: {
        stealthy: {
          available: Boolean(stealthyFetcher?.available?.()),
          python: resolveScraplingPython(config),
          script: config.scraplingScript,
        },
        http: {
          available: Boolean(httpFetcher?.available?.()),
        },
      },
    };
  }

  return { ensureWork, getWork, listWorks, readContent, status };
}
