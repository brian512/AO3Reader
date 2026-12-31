import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { createCache } from '../src/cache.js';
import { RateLimiter } from '../src/rate-limit.js';
import { createService } from '../src/service.js';
import { startServer } from '../src/server.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = await fs.readFile(path.join(here, 'fixtures', 'work.html'), 'utf8');

test('Web server serves UI and JSON API with cache and CSRF guards', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao3r-web-'));
  const config = {
    ...loadConfig({ AO3R_DATA_DIR: dir, AO3R_FETCH_MODE: 'http' }),
    port: 0,
    host: '127.0.0.1',
  };
  const cache = createCache(dir);
  const limiter = new RateLimiter({
    statePath: config.statePath,
    lockPath: config.lockPath,
    minIntervalMs: 6000,
    cooldownMs: 60000,
  });
  const calls = [];
  const httpFetcher = {
    available: () => true,
    fetch: async (url) => {
      calls.push(url);
      return { html: fixture, finalUrl: url, via: 'http' };
    },
  };
  const stealthyFetcher = {
    available: () => false,
    fetch: async () => {
      throw new Error('not available');
    },
  };
  const service = createService({
    config,
    cache,
    limiter,
    fetchers: { http: httpFetcher, stealthy: stealthyFetcher },
  });
  const { server, url } = await startServer({ service, config, port: 0, host: '127.0.0.1' });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  });

  const post = (body, headers = {}) =>
    fetch(`${url}/api/works`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

  // Static WebUI
  const index = await fetch(`${url}/`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type'), /text\/html/);
  assert.match(index.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(await index.text(), /AO3 Reader/);
  const appJs = await fetch(`${url}/app.js`);
  assert.equal(appJs.status, 200);
  assert.match(appJs.headers.get('content-type'), /javascript/);
  const traversal = await fetch(`${url}/..%2fpackage.json`);
  assert.equal(traversal.status, 404);

  // Status + empty library
  const status = await (await fetch(`${url}/api/status`)).json();
  assert.equal(status.ok, true);
  assert.equal(status.worksCount, 0);
  assert.equal(status.limiter.minIntervalMs, 6000);
  assert.equal(status.channels.http.available, true);
  assert.equal(status.channels.stealthy.available, false);
  assert.equal(typeof status.channels.stealthy.python, 'string');
  const emptyList = await (await fetch(`${url}/api/works`)).json();
  assert.equal(emptyList.ok, true);
  assert.equal(emptyList.count, 0);

  // Validation and CSRF guards
  const badUrl = await post({ url: 'https://archiveofourown.org/works/search?q=x' });
  assert.equal(badUrl.status, 400);
  assert.equal((await badUrl.json()).error.code, 'INVALID_URL');

  const wrongType = await fetch(`${url}/api/works`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ url: '123456' }),
  });
  assert.equal(wrongType.status, 415);
  assert.equal((await wrongType.json()).error.code, 'INVALID_ARGUMENT');

  const crossOrigin = await post({ url: '123456' }, { Origin: 'https://evil.example' });
  assert.equal(crossOrigin.status, 403);
  assert.equal(calls.length, 0);

  const missing = await post({});
  assert.equal(missing.status, 400);

  // Fetch, save, list, read
  const created = await post({ url: 'https://archiveofourown.org/works/123456' });
  assert.equal(created.status, 200);
  const createdBody = await created.json();
  assert.equal(createdBody.ok, true);
  assert.equal(createdBody.fromCache, false);
  assert.equal(createdBody.fetchedVia, 'http');
  assert.equal(createdBody.work.title, 'Paper Lanterns');
  assert.match(createdBody.work.content, /## Chapter 1: The Dock/);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /view_full_work=true&view_adult=true/);

  const again = await post({ url: '123456' });
  const againBody = await again.json();
  assert.equal(againBody.fromCache, true);
  assert.equal(calls.length, 1);

  const works = await (await fetch(`${url}/api/works`)).json();
  assert.equal(works.count, 1);
  assert.equal(works.works[0].title, 'Paper Lanterns');
  assert.equal(works.works[0].content, undefined);

  const detail = await (await fetch(`${url}/api/works/123456`)).json();
  assert.equal(detail.ok, true);
  assert.match(detail.work.content, /Second ~~old~~ new/);

  // TXT / MD export downloads
  const txtExport = await fetch(`${url}/api/works/123456/export?format=txt`);
  assert.equal(txtExport.status, 200);
  assert.match(txtExport.headers.get('content-type'), /text\/plain/);
  assert.match(txtExport.headers.get('content-disposition'), /attachment;/);
  assert.match(
    txtExport.headers.get('content-disposition'),
    /filename\*=UTF-8''Paper%20Lanterns\.txt/,
  );
  const txtBody = await txtExport.text();
  assert.match(txtBody, /^《Paper Lanterns》\n作者：one, two/);
  assert.match(txtBody, /【简介】\nFirst line\. Second & more\./);
  assert.match(txtBody, /Chapter 1: The Dock\n\nIt was cold & quiet\./);
  assert.match(txtBody, /Chapter 2\n\nSecond old new\./);
  assert.match(txtBody, /Thanks for reading\./);
  assert.doesNotMatch(txtBody, /##|\*\*|~~/);

  const mdExport = await fetch(`${url}/api/works/123456/export?format=md`);
  assert.equal(mdExport.status, 200);
  assert.match(mdExport.headers.get('content-type'), /text\/markdown/);
  assert.match(await mdExport.text(), /^# Paper Lanterns\n\n## Chapter 1: The Dock/);

  const badExportFormat = await fetch(`${url}/api/works/123456/export?format=pdf`);
  assert.equal(badExportFormat.status, 400);
  assert.equal((await badExportFormat.json()).error.code, 'INVALID_ARGUMENT');

  const missingExport = await fetch(`${url}/api/works/999999/export?format=txt`);
  assert.equal(missingExport.status, 404);
  assert.equal((await missingExport.json()).error.code, 'NOT_FOUND');

  // Series aggregation: library exposes series, detail and merged export in order
  await cache.save(
    {
      workId: '222222',
      title: 'Second Work',
      authors: ['someone'],
      fandoms: ['Original Work'],
      words: 20,
      chaptersText: '1/1',
      fetchedAt: '2026-01-02T00:00:00.000Z',
      fetchedVia: 'http',
      fallback: false,
    },
    '## Chapter 1\n\nSecond body.\n',
  );
  await cache.saveSeries({
    seriesId: '9001',
    title: 'Test Series',
    creators: ['one'],
    summary: 'Series description.',
    notes: 'Series notes.',
    begun: '2024-01-01',
    updated: '2024-06-01',
    url: 'https://archiveofourown.org/series/9001',
    workIds: ['123456', '222222'],
    works: [
      { workId: '123456', title: 'Paper Lanterns', authors: ['one', 'two'] },
      { workId: '222222', title: 'Second Work', authors: ['someone'] },
    ],
    fetchedAt: '2026-01-02T00:00:00.000Z',
    fetchedVia: 'http',
    fallback: false,
  });

  const library = await (await fetch(`${url}/api/works`)).json();
  assert.equal(library.seriesCount, 1);
  assert.equal(library.series[0].seriesId, '9001');
  assert.equal(library.series[0].title, 'Test Series');

  const seriesDetail = await fetch(`${url}/api/series/9001`);
  assert.equal(seriesDetail.status, 200);
  const seriesBody = await seriesDetail.json();
  assert.equal(seriesBody.ok, true);
  assert.equal(seriesBody.series.title, 'Test Series');
  assert.deepEqual(
    seriesBody.works.map((work) => work.workId),
    ['123456', '222222'],
  );
  assert.match(seriesBody.works[1].content, /Second body/);

  const seriesTxt = await fetch(`${url}/api/series/9001/export?format=txt`);
  assert.equal(seriesTxt.status, 200);
  assert.match(seriesTxt.headers.get('content-type'), /text\/plain/);
  assert.match(
    seriesTxt.headers.get('content-disposition'),
    /filename\*=UTF-8''Test%20Series\.txt/,
  );
  const seriesTxtBody = await seriesTxt.text();
  assert.match(seriesTxtBody, /^《Test Series》\n作者：one\n作品数：2/);
  assert.match(seriesTxtBody, /【系列简介】\nSeries description\./);
  assert.match(seriesTxtBody, /【第 1 \/ 2 篇】[\s\S]*《Paper Lanterns》/);
  assert.match(seriesTxtBody, /【第 2 \/ 2 篇】[\s\S]*《Second Work》[\s\S]*Second body\./);
  assert.ok(seriesTxtBody.indexOf('Paper Lanterns') < seriesTxtBody.indexOf('Second Work'));

  const missingSeries = await fetch(`${url}/api/series/999999`);
  assert.equal(missingSeries.status, 404);
  assert.equal((await missingSeries.json()).error.code, 'NOT_FOUND');
  const badSeriesId = await fetch(`${url}/api/series/not-a-number`);
  assert.equal(badSeriesId.status, 400);
  assert.equal((await badSeriesId.json()).error.code, 'INVALID_URL');
  const badSeriesExport = await fetch(`${url}/api/series/9001/export?format=pdf`);
  assert.equal(badSeriesExport.status, 400);
  assert.equal((await badSeriesExport.json()).error.code, 'INVALID_ARGUMENT');

  const notCached = await fetch(`${url}/api/works/999999`);
  assert.equal(notCached.status, 404);
  assert.equal((await notCached.json()).error.code, 'NOT_FOUND');

  const badId = await fetch(`${url}/api/works/not-a-number`);
  assert.equal(badId.status, 400);
  assert.equal((await badId.json()).error.code, 'INVALID_URL');

  const unknownApi = await fetch(`${url}/api/unknown`);
  assert.equal(unknownApi.status, 404);
});

test('POST /api/works syncs a series and its works in order', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao3r-web-series-'));
  const seriesFixture = await fs.readFile(path.join(here, 'fixtures', 'series.html'), 'utf8');
  const page2 =
    '<div id="main"><h2 class="heading">Test Series</h2><dl class="series meta group"><dt>Creator:</dt><dd><a rel="author">test_creator</a></dd></dl><ul class="series work index group"><li id="work_333" class="work blurb"><div class="header module"><h4 class="heading"><a href="/works/333">Third Story</a> by <a rel="author">four</a></h4></div></li></ul></div>';
  const config = {
    ...loadConfig({ AO3R_DATA_DIR: dir, AO3R_FETCH_MODE: 'http' }),
    port: 0,
    host: '127.0.0.1',
  };
  const cache = createCache(dir);
  const limiter = new RateLimiter({
    statePath: config.statePath,
    lockPath: config.lockPath,
    minIntervalMs: 1,
    cooldownMs: 1000,
  });
  const calls = [];
  const httpFetcher = {
    available: () => true,
    fetch: async (url) => {
      calls.push(url);
      if (url.includes('/series/9001')) {
        return {
          html: url.includes('page=2') ? page2 : seriesFixture,
          finalUrl: url,
          via: 'http',
        };
      }
      return { html: fixture, finalUrl: url, via: 'http' };
    },
  };
  const stealthyFetcher = {
    available: () => true,
    fetch: async () => {
      throw new Error('not used');
    },
  };
  const service = createService({
    config,
    cache,
    limiter,
    fetchers: { http: httpFetcher, stealthy: stealthyFetcher },
  });
  const { server, url } = await startServer({ service, config, port: 0, host: '127.0.0.1' });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  });

  const response = await fetch(`${url}/api/works`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://archiveofourown.org/series/9001' }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.type, 'series');
  assert.equal(body.fromCache, false);
  assert.equal(body.fetchedVia, 'http');
  assert.deepEqual(body.series.workIds, ['111', '222', '333']);
  assert.equal(body.works.length, 3);
  assert.equal(calls.length, 5);
  assert.match(calls[0], /\/series\/9001\?view_adult=true/);
  assert.match(calls[1], /\/series\/9001\?page=2/);
  assert.match(calls[2], /\/works\/111/);

  const again = await fetch(`${url}/api/works`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://archiveofourown.org/series/9001' }),
  });
  const againBody = await again.json();
  assert.equal(againBody.type, 'series');
  assert.equal(againBody.fromCache, true);
  assert.equal(calls.length, 5);

  const detail = await (await fetch(`${url}/api/series/9001`)).json();
  assert.deepEqual(
    detail.works.map((work) => work.workId),
    ['111', '222', '333'],
  );
});
