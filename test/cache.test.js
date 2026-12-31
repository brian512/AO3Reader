import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCache } from '../src/cache.js';

test('cache saves, loads and lists works atomically by id', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao3r-cache-'));
  try {
    const cache = createCache(dir);
    assert.equal(await cache.get('123'), null);
    assert.deepEqual(await cache.list(), []);

    const first = await cache.save(
      { workId: '123', title: 'First', fetchedAt: '2026-01-01T00:00:00.000Z' },
      '## Chapter 1\n\nHello.\n',
    );
    assert.equal(first.contentFile, 'content.md');
    assert.equal(first.contentChars, 21);
    await cache.save(
      { workId: '456', title: 'Second', fetchedAt: '2026-01-02T00:00:00.000Z' },
      'Body\n',
    );

    const loaded = await cache.get('123');
    assert.equal(loaded.meta.title, 'First');
    assert.equal(loaded.content, '## Chapter 1\n\nHello.\n');
    assert.equal(await cache.has('123'), true);
    assert.equal(await cache.has('999'), false);

    const list = await cache.list();
    assert.deepEqual(
      list.map((item) => item.workId),
      ['456', '123'],
    );

    await assert.rejects(cache.get('abc'), (error) => error.code === 'INVALID_ARGUMENT');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('cache reports corrupt metadata and list skips corrupt entries', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao3r-cache-'));
  try {
    const cache = createCache(dir);
    await cache.save({ workId: '111', title: 'Good', fetchedAt: '2026-01-01T00:00:00.000Z' }, 'ok');
    const badDir = path.join(dir, 'works', '222');
    await fs.mkdir(badDir, { recursive: true });
    await fs.writeFile(path.join(badDir, 'meta.json'), '{not json');

    await assert.rejects(cache.get('222'), (error) => error.code === 'CACHE_CORRUPT');
    const list = await cache.list();
    assert.deepEqual(
      list.map((item) => item.workId),
      ['111'],
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('cache saves, loads and lists series records and validates ids', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao3r-cache-'));
  try {
    const cache = createCache(dir);
    assert.equal(await cache.getSeries('9001'), null);
    assert.deepEqual(await cache.listSeries(), []);
    await cache.saveSeries({
      seriesId: '9001',
      title: 'Test Series',
      workIds: ['111', '222'],
      works: [{ workId: '111' }, { workId: '222' }],
      fetchedAt: '2026-01-01T00:00:00.000Z',
    });
    const loaded = await cache.getSeries('9001');
    assert.equal(loaded.title, 'Test Series');
    assert.deepEqual(loaded.workIds, ['111', '222']);
    const list = await cache.listSeries();
    assert.equal(list.length, 1);
    await assert.rejects(cache.getSeries('abc'), (error) => error.code === 'INVALID_ARGUMENT');
    await fs.writeFile(path.join(dir, 'series', '9001', 'meta.json'), '{bad');
    await assert.rejects(cache.getSeries('9001'), (error) => error.code === 'CACHE_CORRUPT');
    assert.deepEqual(await cache.listSeries(), []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
