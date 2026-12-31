import { AppError } from './errors.js';

export const AO3_ORIGIN = 'https://archiveofourown.org';
const ALLOWED_HOSTS = new Set(['archiveofourown.org', 'www.archiveofourown.org']);

function buildWorkRef(workId) {
  if (!/^\d+$/.test(workId)) {
    throw new AppError('INVALID_URL', `Invalid AO3 work id: "${workId}"`);
  }
  const sourceUrl = `${AO3_ORIGIN}/works/${workId}`;
  const canonicalUrl = `${sourceUrl}?view_full_work=true&view_adult=true`;
  return { type: 'work', workId, sourceUrl, canonicalUrl };
}

function buildSeriesRef(seriesId) {
  if (!/^\d+$/.test(seriesId)) {
    throw new AppError('INVALID_URL', `Invalid AO3 series id: "${seriesId}"`);
  }
  const sourceUrl = `${AO3_ORIGIN}/series/${seriesId}`;
  const canonicalUrl = `${sourceUrl}?view_adult=true`;
  return { type: 'series', seriesId, sourceUrl, canonicalUrl };
}

/**
 * Accepts:
 *   - numeric work id
 *   - /works/<id> or /works/<id>/chapters/<cid>
 *   - /series/<id>
 *   - archiveofourown.org URLs for the above
 * Search, tag listing, downloads, bookmarks and other paths are rejected.
 */
export function parseAo3Target(input) {
  let raw = String(input ?? '').trim();
  if (!raw) {
    throw new AppError('INVALID_URL', 'A work/series URL or numeric work id is required');
  }
  if (/^\d+$/.test(raw)) return buildWorkRef(raw);

  if (
    raw.startsWith('/') ||
    raw.startsWith('works/') ||
    raw.startsWith('series/')
  ) {
    raw = `${AO3_ORIGIN}${raw.startsWith('/') ? '' : '/'}${raw}`;
  }

  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError('INVALID_URL', `Not a valid URL or work id: "${input}"`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new AppError('INVALID_URL', 'Only http(s) AO3 links are supported');
  }
  if (!ALLOWED_HOSTS.has(url.hostname.toLowerCase())) {
    throw new AppError(
      'INVALID_URL',
      `Unsupported host "${url.hostname}". Only archiveofourown.org links are supported.`,
    );
  }

  const workMatch = url.pathname.match(/^\/works\/(\d+)(?:\/chapters\/\d+)?\/?$/);
  if (workMatch) return buildWorkRef(workMatch[1]);

  const seriesMatch = url.pathname.match(/^\/series\/(\d+)\/?$/);
  if (seriesMatch) return buildSeriesRef(seriesMatch[1]);

  throw new AppError(
    'INVALID_URL',
    'Only single work (/works/<id>) or series (/series/<id>) links are supported (no search, tag lists, downloads or other pages).',
  );
}

export function parseWorkRef(input) {
  const target = parseAo3Target(input);
  if (target.type !== 'work') {
    throw new AppError(
      'INVALID_URL',
      'Only single work links are supported here, e.g. https://archiveofourown.org/works/<id>',
    );
  }
  return target;
}

export function parseSeriesRef(input) {
  const target = parseAo3Target(input);
  if (target.type !== 'series') {
    throw new AppError(
      'INVALID_URL',
      'Only series links are supported here, e.g. https://archiveofourown.org/series/<id>',
    );
  }
  return target;
}

export function isValidWorkId(value) {
  return /^\d+$/.test(String(value ?? ''));
}

export function isValidSeriesId(value) {
  return /^\d+$/.test(String(value ?? ''));
}
