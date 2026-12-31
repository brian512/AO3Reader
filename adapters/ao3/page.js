/**
 * AO3 work page reader for OpenCLI (private adapter, installed to
 * ~/.opencli/clis/ao3/page.js by `ao3r setup`).
 *
 * Returns the raw HTML of a single AO3 work page so that AO3Reader can parse
 * metadata and chapter text locally. It deliberately:
 *   - only accepts archiveofourown.org /works/<id> links
 *   - never searches, paginates, downloads, or logs in on the user's behalf
 *   - does not retry; rate limiting lives in AO3Reader's request gate
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';

const ALLOWED_HOSTS = new Set(['archiveofourown.org', 'www.archiveofourown.org']);

function normalizeWorkUrl(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new ArgumentError('AO3 work URL is required');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ArgumentError(`Not a valid URL: ${raw}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ArgumentError('Only http(s) AO3 work URLs are supported');
  }
  if (!ALLOWED_HOSTS.has(url.hostname.toLowerCase())) {
    throw new ArgumentError(
      `Unsupported host "${url.hostname}"; only archiveofourown.org work pages are supported`,
    );
  }
  const match = url.pathname.match(/^\/works\/(\d+)(?:\/chapters\/\d+)?\/?$/);
  if (!match) {
    throw new ArgumentError(
      'Only single work paths (/works/<id>) are supported; search, tag lists, downloads and other pages are out of scope',
    );
  }
  return `https://archiveofourown.org/works/${match[1]}?view_full_work=true&view_adult=true`;
}

cli({
  site: 'ao3',
  name: 'page',
  access: 'read',
  description: 'Fetch one AO3 work page as raw HTML (public works only; no search or batch)',
  domain: 'archiveofourown.org',
  strategy: Strategy.COOKIE,
  browser: true,
  // AO3Reader 在 func 内显式 page.goto 到作品页；必须关闭 OpenCLI 的
  // COOKIE+domain 默认预导航，否则每次抓取会先额外请求一次 AO3 首页，
  // 既绕过限频计数，也容易触发 429。
  navigateBefore: false,
  args: [
    {
      name: 'url',
      required: true,
      positional: true,
      help: 'AO3 work URL, e.g. https://archiveofourown.org/works/<id>',
    },
  ],
  columns: ['url', 'title', 'html'],
  func: async (page, args) => {
    if (!page) throw new CommandExecutionError('Browser session required for ao3 page');
    const targetUrl = normalizeWorkUrl(args.url);
    try {
      await page.goto(targetUrl, { waitUntil: 'load' });
    } catch (error) {
      throw new CommandExecutionError(
        `Navigation to AO3 failed: ${error && error.message ? error.message : error}`,
      );
    }
    const payload = await page.evaluate(`(() => {
      const root = document.documentElement;
      return {
        url: String(window.location.href || ''),
        title: String(document.title || ''),
        html: root ? root.outerHTML : '',
      };
    })()`);
    if (!payload || typeof payload.html !== 'string' || !payload.html.trim()) {
      throw new CommandExecutionError('AO3 page returned empty HTML');
    }
    return [
      {
        url: payload.url || targetUrl,
        title: payload.title || '',
        html: payload.html,
      },
    ];
  },
});
