/**
 * Read orchestration: cache lookup -> file lock -> rate slot -> fetch -> parse
 * -> cache save. A cache hit never waits on or touches the rate limiter.
 * Series sync fetches the series page (including pagination pages) and then
 * each work sequentially, every real request going through the limiter.
 */
import { AppError, toAppError } from './errors.js';
import { parseAo3Target, parseWorkRef, parseSeriesRef } from './url.js';
import { parseWorkHtml, parseSeriesHtml } from './parser.js';
import { detectHtmlBlock } from './fetchers.js';
import { APP_VERSION, FETCH_MODES, resolveScraplingPython } from './config.js';

const FALLBACKABLE = new Set(['SCRAPLING_FAILED']);
const MAX_SERIES_PAGES = 50;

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

  async function loadCachedWork(workId) {
    const cached = await cache.get(workId);
    if (!cached) return null;
    return { ...cached.meta, content: cached.content };
  }

  /**
   * Must be called while holding limiter lock. Handles rate slots, channel
   * fallback, block detection and outcome recording.
   */
  async function fetchThroughChannels(canonicalUrl, mode, onFetched) {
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
        const fetched = await fetcher.fetch(canonicalUrl);

        const block = detectHtmlBlock(fetched.html);
        if (block === 'RATE_LIMITED') {
          throw new AppError('RATE_LIMITED', 'AO3 returned a robot/rate-limit page.');
        }
        if (block === 'PLATFORM_BLOCKED') {
          throw new AppError('PLATFORM_BLOCKED', 'AO3/Cloudflare returned a challenge page.');
        }

        const result = await onFetched(fetched, { channelName, fallback: index > 0 });
        await limiter.recordOutcome({ via: channelName, outcome: 'ok' });
        return result;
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
          outcome: appError.code === 'SCRAPLING_UNAVAILABLE' ? 'channel_unavailable' : 'error',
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
  }

  function resolveMode(via) {
    const mode = via || config.fetchMode || 'auto';
    if (!FETCH_MODES.includes(mode)) {
      throw new AppError(
        'INVALID_ARGUMENT',
        `Fetch mode must be ${FETCH_MODES.join(', ')}, got "${mode}"`,
      );
    }
    return mode;
  }

  async function ensureWorkByRef(ref, { refresh = false, via = null } = {}) {
    const mode = resolveMode(via);

    if (!refresh) {
      const cached = await loadCachedWork(ref.workId);
      if (cached) {
        return { work: cached, fromCache: true, fetchedVia: 'cache', fallback: false };
      }
    }

    return limiter.withLock(async () => {
      if (!refresh) {
        const cached = await loadCachedWork(ref.workId);
        if (cached) {
          return { work: cached, fromCache: true, fetchedVia: 'cache', fallback: false };
        }
      }

      return fetchThroughChannels(ref.canonicalUrl, mode, async (fetched, { channelName, fallback }) => {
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
          fallback,
          fetchedUrl: fetched.finalUrl || ref.canonicalUrl,
        };
        const saved = await cache.save(meta, parsed.contentMarkdown);
        return {
          work: { ...saved, content: parsed.contentMarkdown },
          fromCache: false,
          fetchedVia: channelName,
          fallback,
        };
      });
    });
  }

  async function ensureWork(input, options = {}) {
    return ensureWorkByRef(parseWorkRef(input), options);
  }

  async function loadCachedSeries(seriesId, { strict = false } = {}) {
    const meta = await cache.getSeries(seriesId);
    if (!meta) return null;
    const works = [];
    for (const workId of meta.workIds) {
      let cached;
      try {
        cached = await cache.get(workId);
      } catch (error) {
        if (strict) throw error;
        return null;
      }
      if (!cached) {
        if (strict) {
          throw new AppError(
            'CACHE_CORRUPT',
            `Series ${seriesId} references missing cached work ${workId}`,
          );
        }
        return null;
      }
      works.push({ ...cached.meta, content: cached.content });
    }
    return { series: meta, works };
  }

  async function ensureSeriesByRef(ref, { refresh = false, via = null } = {}) {
    const mode = resolveMode(via);
    const seriesId = ref.seriesId;

    if (!refresh) {
      const cached = await loadCachedSeries(seriesId);
      if (cached) {
        return { ...cached, fromCache: true, fetchedVia: 'cache', fallback: false };
      }
    }

    const seenPages = new Set();
    const listing = [];
    const seenWorks = new Set();
    let nextUrl = ref.canonicalUrl;
    let pageCount = 0;
    let seriesMeta = null;
    let firstVia = null;
    let anyFallback = false;
    let firstFinalUrl = ref.canonicalUrl;

    while (nextUrl && pageCount < MAX_SERIES_PAGES) {
      if (seenPages.has(nextUrl)) break;
      seenPages.add(nextUrl);
      pageCount += 1;
      const pageResult = await limiter.withLock(() =>
        fetchThroughChannels(nextUrl, mode, async (fetched, { channelName, fallback }) => {
          const parsedPage = parseSeriesHtml(fetched.html, {
            seriesId,
            pageUrl: fetched.finalUrl || nextUrl,
          });
          return {
            parsedPage,
            fetchedVia: channelName,
            fallback,
            finalUrl: fetched.finalUrl || nextUrl,
          };
        }),
      );
      const { parsedPage, fetchedVia, fallback, finalUrl } = pageResult;
      if (!seriesMeta) {
        seriesMeta = {
          schemaVersion: 1,
          seriesId,
          title: parsedPage.meta.title,
          creators: parsedPage.meta.creators,
          summary: parsedPage.meta.summary,
          notes: parsedPage.meta.notes,
          begun: parsedPage.meta.begun,
          updated: parsedPage.meta.updated,
          stats: parsedPage.meta.stats,
        };
        firstVia = fetchedVia;
        firstFinalUrl = finalUrl;
      }
      if (fallback) anyFallback = true;
      for (const item of parsedPage.works) {
        if (seenWorks.has(item.workId)) continue;
        seenWorks.add(item.workId);
        listing.push(item);
      }
      nextUrl = parsedPage.nextPageUrl;
    }

    if (!seriesMeta || !listing.length) {
      throw new AppError('PARSE_ERROR', 'AO3 series page did not contain any works.');
    }

    const works = [];
    for (const item of listing) {
      const workResult = await ensureWorkByRef(parseWorkRef(item.workId), { refresh, via });
      works.push(workResult.work);
    }

    const workSummaries = listing.map((item, index) => {
      const work = works[index];
      return {
        workId: item.workId,
        title: work?.title || item.title,
        authors: work?.authors?.length ? work.authors : item.authors,
        fandoms: work?.fandoms?.length ? work.fandoms : item.fandoms,
      };
    });
    const record = {
      ...seriesMeta,
      url: ref.sourceUrl,
      canonicalUrl: ref.canonicalUrl,
      workIds: listing.map((item) => item.workId),
      works: workSummaries,
      pageCount,
      fetchedAt: clock().toISOString(),
      fetchedVia: firstVia,
      fallback: anyFallback,
      fetchedUrl: firstFinalUrl,
    };
    const savedSeries = await cache.saveSeries(record);
    return {
      series: savedSeries,
      works,
      fromCache: false,
      fetchedVia: firstVia,
      fallback: anyFallback,
    };
  }

  async function ensureSeries(input, options = {}) {
    return ensureSeriesByRef(parseSeriesRef(input), options);
  }

  async function ensureTarget(input, options = {}) {
    const ref = parseAo3Target(input);
    if (ref.type === 'series') {
      const result = await ensureSeriesByRef(ref, options);
      return { type: 'series', ...result };
    }
    const result = await ensureWorkByRef(ref, options);
    return { type: 'work', ...result };
  }

  async function getWork(workId) {
    return loadCachedWork(workId);
  }

  async function getSeries(seriesId) {
    return loadCachedSeries(seriesId, { strict: true });
  }

  async function listWorks() {
    return cache.list();
  }

  async function listSeries() {
    return cache.listSeries();
  }

  async function readContent(workId) {
    const cached = await cache.get(workId);
    return cached ? cached.content : null;
  }

  async function status() {
    const limiterStatus = await limiter.status();
    const works = await cache.list();
    const series = await cache.listSeries();
    return {
      app: APP_VERSION,
      dataDir: config.dataDir,
      fetchMode: config.fetchMode,
      worksCount: works.length,
      seriesCount: series.length,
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

  return {
    ensureTarget,
    ensureWork,
    ensureSeries,
    getWork,
    getSeries,
    listWorks,
    listSeries,
    readContent,
    status,
  };
}
