import test from 'node:test';
import assert from 'node:assert/strict';
import { parseWorkRef, isValidWorkId } from '../src/url.js';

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
});
