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

  const notCached = await fetch(`${url}/api/works/999999`);
  assert.equal(notCached.status, 404);
  assert.equal((await notCached.json()).error.code, 'NOT_FOUND');

  const badId = await fetch(`${url}/api/works/not-a-number`);
  assert.equal(badId.status, 400);
  assert.equal((await badId.json()).error.code, 'INVALID_URL');

  const unknownApi = await fetch(`${url}/api/unknown`);
  assert.equal(unknownApi.status, 404);
});
