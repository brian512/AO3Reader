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

test('CLI setup installs the private adapter idempotently', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao3r-setup-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'clis', 'ao3', 'page.js');
  const env = {
    AO3R_DATA_DIR: path.join(dir, 'data'),
    AO3R_OPENCLI_ADAPTER_PATH: target,
  };

  const first = makeIo(env);
  assert.equal(await runCli(['setup', '--json'], first), 0);
  const firstOut = JSON.parse(first.out());
  assert.equal(firstOut.changed, true);
  assert.equal(firstOut.adapterPath, target);
  const installed = await fs.readFile(target, 'utf8');
  assert.match(installed, /site: 'ao3'/);
  assert.match(installed, /name: 'page'/);

  const second = makeIo(env);
  assert.equal(await runCli(['setup', '--json'], second), 0);
  assert.equal(JSON.parse(second.out()).changed, false);
});
