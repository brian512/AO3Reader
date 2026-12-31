import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli.js';
import { createCache } from '../src/cache.js';

const here = path.dirname(fileURLToPath(import.meta.url));

function makeIo(env) {
  const out = [];
  const err = [];
  return {
    env,
    stdout: { isTTY: false, write: (chunk) => out.push(chunk) },
    stderr: { isTTY: false, write: (chunk) => err.push(chunk) },
    out: () => out.join(''),
    err: () => err.join(''),
  };
}

test('CLI serves cached works as JSON/Markdown without network', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao3r-cli-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cache = createCache(dir);
  await cache.save(
    {
      workId: '123456',
      title: 'Cached Story',
      authors: ['someone'],
      url: 'https://archiveofourown.org/works/123456',
      canonicalUrl: 'https://archiveofourown.org/works/123456?view_full_work=true&view_adult=true',
      fetchedAt: '2026-01-01T00:00:00.000Z',
      fetchedVia: 'http',
      fallback: false,
      words: 12,
      chaptersText: '1',
    },
    '## Chapter 1\n\nHello from cache.\n',
  );
  const env = { AO3R_DATA_DIR: dir };

  const readIo = makeIo(env);
  assert.equal(await runCli(['read', '123456', '--format', 'json'], readIo), 0);
  const readOut = JSON.parse(readIo.out());
  assert.equal(readOut.ok, true);
  assert.equal(readOut.fromCache, true);
  assert.equal(readOut.fetchedVia, 'cache');
  assert.equal(readOut.work.title, 'Cached Story');
  assert.equal(readOut.work.content, '## Chapter 1\n\nHello from cache.\n');

  const noContentIo = makeIo(env);
  assert.equal(await runCli(['read', '123456', '--json', '--no-content'], noContentIo), 0);
  assert.equal(JSON.parse(noContentIo.out()).work.content, undefined);

  const listIo = makeIo(env);
  assert.equal(await runCli(['list', '--json'], listIo), 0);
  const listOut = JSON.parse(listIo.out());
  assert.equal(listOut.count, 1);
  assert.equal(listOut.works[0].workId, '123456');

  const showIo = makeIo(env);
  assert.equal(await runCli(['show', '123456', '--json'], showIo), 0);
  assert.equal(JSON.parse(showIo.out()).work.title, 'Cached Story');

  const catIo = makeIo(env);
  assert.equal(await runCli(['cat', '123456'], catIo), 0);
  assert.equal(catIo.out(), '## Chapter 1\n\nHello from cache.\n');

  const statusIo = makeIo(env);
  assert.equal(await runCli(['status', '--json'], statusIo), 0);
  const statusOut = JSON.parse(statusIo.out());
  assert.equal(statusOut.worksCount, 1);
  assert.equal(statusOut.limiter.minIntervalMs, 6000);

  const exportIo = makeIo(env);
  const exportPath = path.join(dir, 'out', 'story.txt');
  assert.equal(
    await runCli(['export', '123456', '--output', exportPath, '--json'], exportIo),
    0,
  );
  const exportOut = JSON.parse(exportIo.out());
  assert.equal(exportOut.ok, true);
  assert.equal(exportOut.workId, '123456');
  assert.equal(exportOut.type, 'txt');
  assert.equal(exportOut.path, path.resolve(exportPath));
  assert.equal(exportOut.filename, 'Cached Story.txt');
  const exportedTxt = await fs.readFile(exportPath, 'utf8');
  assert.match(exportedTxt, /^《Cached Story》\n作者：someone/);
  assert.match(exportedTxt, /Chapter 1\n\nHello from cache\./);
  assert.doesNotMatch(exportedTxt, /##/);

  const exportMdIo = makeIo(env);
  const exportMdPath = path.join(dir, 'out', 'story.md');
  assert.equal(
    await runCli(['export', '123456', '-o', exportMdPath, '--type', 'md', '--json'], exportMdIo),
    0,
  );
  assert.equal(JSON.parse(exportMdIo.out()).type, 'md');
  assert.match(await fs.readFile(exportMdPath, 'utf8'), /^# Cached Story\n\n## Chapter 1/);

  const badTypeIo = makeIo(env);
  assert.equal(await runCli(['export', '123456', '--type', 'pdf', '--json'], badTypeIo), 2);
  assert.equal(JSON.parse(badTypeIo.err()).error.code, 'INVALID_ARGUMENT');

  const missingExportIo = makeIo(env);
  assert.equal(await runCli(['export', '999999', '--json'], missingExportIo), 5);
  assert.equal(JSON.parse(missingExportIo.err()).error.code, 'NOT_FOUND');

  await cache.save(
    {
      workId: '222222',
      title: 'Second Story',
      authors: ['two'],
      words: 20,
      chaptersText: '1',
      url: 'https://archiveofourown.org/works/222222',
      fetchedAt: '2026-01-02T00:00:00.000Z',
      fetchedVia: 'http',
      fallback: false,
    },
    '## Chapter 1\n\nSecond body.\n',
  );
  await cache.saveSeries({
    seriesId: '9001',
    title: 'Test Series',
    creators: ['someone'],
    summary: 'Series summary.',
    notes: '',
    begun: '2024-01-01',
    updated: '2024-06-01',
    url: 'https://archiveofourown.org/series/9001',
    workIds: ['123456', '222222'],
    works: [
      { workId: '123456', title: 'Cached Story', authors: ['someone'] },
      { workId: '222222', title: 'Second Story', authors: ['two'] },
    ],
    fetchedAt: '2026-01-02T00:00:00.000Z',
    fetchedVia: 'http',
    fallback: false,
  });
  const seriesUrl = 'https://archiveofourown.org/series/9001';

  const listSeriesIo = makeIo(env);
  assert.equal(await runCli(['list', '--json'], listSeriesIo), 0);
  const listSeriesOut = JSON.parse(listSeriesIo.out());
  assert.equal(listSeriesOut.seriesCount, 1);
  assert.equal(listSeriesOut.series[0].seriesId, '9001');

  const showSeriesIo = makeIo(env);
  assert.equal(await runCli(['show', seriesUrl, '--json'], showSeriesIo), 0);
  assert.equal(JSON.parse(showSeriesIo.out()).series.title, 'Test Series');

  const readSeriesIo = makeIo(env);
  assert.equal(await runCli(['read', seriesUrl, '--json'], readSeriesIo), 0);
  const readSeriesOut = JSON.parse(readSeriesIo.out());
  assert.equal(readSeriesOut.type, 'series');
  assert.equal(readSeriesOut.fromCache, true);
  assert.equal(readSeriesOut.works.length, 2);

  const seriesExportIo = makeIo(env);
  const seriesPath = path.join(dir, 'out', 'series.txt');
  assert.equal(
    await runCli(['export', seriesUrl, '-o', seriesPath, '--json'], seriesExportIo),
    0,
  );
  const seriesExportOut = JSON.parse(seriesExportIo.out());
  assert.equal(seriesExportOut.kind, 'series');
  assert.equal(seriesExportOut.workCount, 2);
  assert.equal(seriesExportOut.filename, 'Test Series.txt');
  const seriesTxt = await fs.readFile(seriesPath, 'utf8');
  assert.match(seriesTxt, /^《Test Series》\n作者：someone\n作品数：2/);
  assert.match(seriesTxt, /【第 1 \/ 2 篇】[\s\S]*《Cached Story》[\s\S]*Hello from cache\./);
  assert.match(seriesTxt, /【第 2 \/ 2 篇】[\s\S]*《Second Story》[\s\S]*Second body\./);
  assert.ok(seriesTxt.indexOf('Cached Story') < seriesTxt.indexOf('Second Story'));

  const catSeriesIo = makeIo(env);
  assert.equal(await runCli(['cat', seriesUrl], catSeriesIo), 0);
  assert.match(catSeriesIo.out(), /^# 系列：Test Series/);
  assert.ok(catSeriesIo.out().indexOf('# Cached Story') < catSeriesIo.out().indexOf('# Second Story'));
});

test('CLI returns typed JSON errors and stable exit codes', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao3r-cli-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = { AO3R_DATA_DIR: dir };

  const unknown = makeIo(env);
  assert.equal(await runCli(['frobnicate'], unknown), 2);
  assert.equal(unknown.out(), '');
  assert.equal(JSON.parse(unknown.err()).error.code, 'INVALID_ARGUMENT');

  const missing = makeIo(env);
  assert.equal(await runCli(['show', '424242', '--json'], missing), 5);
  assert.equal(JSON.parse(missing.err()).error.code, 'NOT_FOUND');

  const badUrl = makeIo(env);
  assert.equal(await runCli(['read', 'https://example.org/works/1', '--json'], badUrl), 2);
  assert.equal(JSON.parse(badUrl.err()).error.code, 'INVALID_URL');

  // Persisted cooldown rejects fast without attempting a fetch.
  await fs.writeFile(
    path.join(dir, 'state.json'),
    JSON.stringify({
      schemaVersion: 1,
      lastAttemptAtMs: null,
      cooldownUntilMs: Date.now() + 60000,
      cooldownCode: 'RATE_LIMITED',
    }),
  );
  const cooling = makeIo(env);
  assert.equal(await runCli(['read', '424242', '--via', 'http', '--json'], cooling), 3);
  const coolingErr = JSON.parse(cooling.err());
  assert.equal(coolingErr.error.code, 'RATE_LIMITED');
  assert.ok(coolingErr.error.retryAfterSeconds > 0);
  assert.ok(coolingErr.error.retryAt);
});

test('CLI setup checks the Scrapling bridge runtime', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao3r-setup-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  // Cross-platform fake interpreter: use Node itself to run a small JS script
  // that prints the --check JSON, so no /bin/sh or shebang is needed.
  const fakeScript = path.join(dir, 'fake-bridge.js');
  await fs.writeFile(
    fakeScript,
    'process.stdout.write(JSON.stringify({ok:true,scraplingVersion:"0.5.4",python:"3.11.15",browser:{mode:"real_chrome",available:true},issues:[]})+"\\n");\n',
  );
  const env = {
    AO3R_DATA_DIR: path.join(dir, 'data'),
    AO3R_SCRAPLING_PYTHON: process.execPath,
    AO3R_SCRAPLING_SCRIPT: fakeScript,
  };

  const okIo = makeIo(env);
  assert.equal(await runCli(['setup', '--json'], okIo), 0);
  const okOut = JSON.parse(okIo.out());
  assert.equal(okOut.ok, true);
  assert.equal(okOut.available, true);
  assert.equal(okOut.scraplingVersion, '0.5.4');
  assert.equal(okOut.bridgePython, process.execPath);
  assert.equal(okOut.script, fakeScript);

  const missingIo = makeIo({ ...env, AO3R_SCRAPLING_PYTHON: path.join(dir, 'no-such-python') });
  assert.equal(await runCli(['setup', '--json'], missingIo), 7);
  const missingErr = JSON.parse(missingIo.err());
  assert.equal(missingErr.error.code, 'SCRAPLING_UNAVAILABLE');
});
