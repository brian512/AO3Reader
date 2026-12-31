import { AppError } from './errors.js';

export const AO3_ORIGIN = 'https://archiveofourown.org';
const ALLOWED_HOSTS = new Set(['archiveofourown.org', 'www.archiveofourown.org']);

function buildRef(workId) {
  if (!/^\d+$/.test(workId)) {
    throw new AppError('INVALID_URL', `Invalid AO3 work id: "${workId}"`);
  }
  const sourceUrl = `${AO3_ORIGIN}/works/${workId}`;
  const canonicalUrl = `${sourceUrl}?view_full_work=true&view_adult=true`;
  return { workId, sourceUrl, canonicalUrl };
}

/**
 * Accepts a numeric work id, a /works/<id> path, or an archiveofourown.org
 * work URL (including /works/<id>/chapters/<cid> links).
 *
 * Scope is deliberately narrow: single-work links only. Search, tag listing,
 * downloads, bookmarks and other paths are rejected.
 */
export function parseWorkRef(input) {
  let raw = String(input ?? '').trim();
  if (!raw) {
    throw new AppError('INVALID_URL', 'A work URL or numeric work id is required');
  }
  if (/^\d+$/.test(raw)) return buildRef(raw);

  if (raw.startsWith('/') || raw.startsWith('works/')) {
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
      `Unsupported host "${url.hostname}". Only archiveofourown.org work links are supported.`,
    );
  }
  const match = url.pathname.match(/^\/works\/(\d+)(?:\/chapters\/\d+)?\/?$/);
  if (!match) {
    throw new AppError(
      'INVALID_URL',
      'Only single work links are supported, e.g. https://archiveofourown.org/works/<id> (no search, tag list, downloads or other pages).',
    );
  }
  return buildRef(match[1]);
}

export function isValidWorkId(value) {
  return /^\d+$/.test(String(value ?? ''));
}
