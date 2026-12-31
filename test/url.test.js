import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAo3Target, parseSeriesRef, parseWorkRef, isValidWorkId, isValidSeriesId } from '../src/url.js';

test('accepts numeric ids, work paths and work/chapter URLs', () => {
  assert.equal(parseWorkRef('62407186').workId, '62407186');
  assert.equal(parseWorkRef('works/62407186').workId, '62407186');
  assert.equal(parseWorkRef('/works/62407186').workId, '62407186');
  const fromUrl = parseWorkRef('https://archiveofourown.org/works/62407186?view_full_work=true');
  assert.equal(fromUrl.workId, '62407186');
  assert.equal(
    fromUrl.canonicalUrl,
    'https://archiveofourown.org/works/62407186?view_full_work=true&view_adult=true',
  );
  assert.equal(fromUrl.sourceUrl, 'https://archiveofourown.org/works/62407186');
  assert.equal(
    parseWorkRef('https://www.archiveofourown.org/works/123/chapters/456/').workId,
    '123',
  );
});

test('normalizes full-work and chapter URLs to the same full-work cache key', () => {
  const forms = [
    'https://archiveofourown.org/works/23092108?view_full_work=true',
    'https://archiveofourown.org/works/23092108/chapters/55244812',
    'https://archiveofourown.org/works/23092108/chapters/55244812?view_full_work=true',
    'https://archiveofourown.org/works/23092108',
    '23092108',
  ];
  for (const input of forms) {
    const ref = parseWorkRef(input);
    assert.equal(ref.type, 'work');
    assert.equal(ref.workId, '23092108');
    assert.equal(ref.sourceUrl, 'https://archiveofourown.org/works/23092108');
    assert.equal(
      ref.canonicalUrl,
      'https://archiveofourown.org/works/23092108?view_full_work=true&view_adult=true',
      input,
    );
  }
});

test('rejects search, tag lists, downloads and other sites', () => {
  const bad = [
    '',
    'abc',
    'https://archiveofourown.org/works/search?work_search%5Bquery%5D=x',
    'https://archiveofourown.org/works',
    'https://archiveofourown.org/tags/Fluff/works',
    'https://archiveofourown.org/works/123/bookmarks',
    'https://archiveofourown.org/downloads/123/work.html',
    'https://archiveofourown.org/works/123/downloads',
    'https://evil.example/works/123',
    'https://archiveofourown.org.evil.example/works/123',
    'ftp://archiveofourown.org/works/123',
    '/works/search',
  ];
  for (const input of bad) {
    assert.throws(
      () => parseWorkRef(input),
      (error) => error.code === 'INVALID_URL' && error.exitCode === 2,
      `should reject ${JSON.stringify(input)}`,
    );
  }
});

test('isValidWorkId only accepts digits', () => {
  assert.equal(isValidWorkId('123'), true);
  assert.equal(isValidWorkId('12a'), false);
  assert.equal(isValidWorkId(''), false);
  assert.equal(isValidSeriesId('456'), true);
  assert.equal(isValidSeriesId('x'), false);
});

test('accepts series links via parseAo3Target / parseSeriesRef', () => {
  const fromUrl = parseAo3Target('https://archiveofourown.org/series/4824256?page=2');
  assert.equal(fromUrl.type, 'series');
  assert.equal(fromUrl.seriesId, '4824256');
  assert.equal(fromUrl.sourceUrl, 'https://archiveofourown.org/series/4824256');
  assert.equal(fromUrl.canonicalUrl, 'https://archiveofourown.org/series/4824256?view_adult=true');
  assert.equal(parseAo3Target('/series/42').seriesId, '42');
  assert.equal(parseAo3Target('series/42').seriesId, '42');
  assert.equal(parseSeriesRef('https://archiveofourown.org/series/42').seriesId, '42');
  assert.equal(parseAo3Target('123').type, 'work');
  assert.throws(() => parseWorkRef('https://archiveofourown.org/series/42'), (error) => error.code === 'INVALID_URL');
  assert.throws(() => parseSeriesRef('123'), (error) => error.code === 'INVALID_URL');
  for (const bad of [
    'https://archiveofourown.org/series/abc',
    'https://archiveofourown.org/series/42/bookmarks',
    'https://archiveofourown.org/series',
    'https://evil.example/series/42',
  ]) {
    assert.throws(() => parseAo3Target(bad), (error) => error.code === 'INVALID_URL');
  }
});
