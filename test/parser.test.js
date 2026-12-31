import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseWorkHtml, parseSeriesHtml, parseHtml, findAll, hasClass, decodeEntities } from '../src/parser.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = fs.readFileSync(path.join(here, 'fixtures', 'work.html'), 'utf8');
const seriesFixture = fs.readFileSync(path.join(here, 'fixtures', 'series.html'), 'utf8');

test('parseHtml builds a tolerant tree and decodes entities', () => {
  const dom = parseHtml('<div class="a"><p>One &amp; two<br>three</p><img src="x.png"><p>unclosed</div>');
  const divs = findAll(dom, (n) => hasClass(n, 'a'));
  assert.equal(divs.length, 1);
  assert.equal(decodeEntities('&#x4e2d;&#25991;&nbsp;&amp;'), '中文\u00a0&');
});

test('parses work metadata, chapters and markdown content', () => {
  const { meta, chapters, contentMarkdown } = parseWorkHtml(fixture, { workId: '123456' });

  assert.equal(meta.workId, '123456');
  assert.equal(meta.title, 'Paper Lanterns');
  assert.deepEqual(meta.authors, ['one', 'two']);
  assert.deepEqual(meta.fandoms, ['Harbor Lights', 'Original Work']);
  assert.equal(meta.rating, 'Teen And Up Audiences');
  assert.deepEqual(meta.warnings, ['No Archive Warnings Apply']);
  assert.deepEqual(meta.relationships, ['A & B']);
  assert.deepEqual(meta.characters, ['Mira']);
  assert.deepEqual(meta.tags, ['Fluff', 'Night Market & Tea']);
  assert.deepEqual(meta.categories, ['F/F']);
  assert.equal(meta.language, 'English');
  assert.equal(meta.words, 1234);
  assert.equal(meta.chaptersText, '2/3');
  assert.equal(meta.chapterCount, 2);
  assert.equal(meta.publishedChapters, 2);
  assert.equal(meta.totalChapters, 3);
  assert.equal(meta.published, '2024-05-01');
  assert.equal(meta.updated, '2024-06-02');
  assert.equal(meta.summary, 'First line. Second & more.');
  assert.equal(meta.notes, 'Author note here.');
  assert.equal(meta.endNotes, 'Thanks for reading.');
  assert.deepEqual(meta.stats, { comments: 7, kudos: 42, bookmarks: 5, hits: 900 });

  assert.equal(chapters.length, 2);
  assert.deepEqual(
    chapters.map((chapter) => chapter.title),
    ['Chapter 1: The Dock', 'Chapter 2'],
  );

  assert.match(contentMarkdown, /^## Chapter 1: The Dock\n\n/);
  assert.match(contentMarkdown, /\*cold\* & quiet\./);
  assert.match(contentMarkdown, /She waited\./);
  assert.match(contentMarkdown, /> A quote\./);
  assert.match(contentMarkdown, /- One\n- Two \*\*bold\*\*/);
  assert.match(contentMarkdown, /\[see\]\(https:\/\/archiveofourown\.org\/works\/1\)/);
  assert.match(contentMarkdown, /\[out\]\(https:\/\/example\.org\/x\)/);
  assert.match(contentMarkdown, /\| Col A \| Col B \|\n\| --- \| --- \|\n\| 1 \| 2 \|/);
  assert.match(contentMarkdown, /```\nconst x = 1;\n<tag>\n```/);
  assert.match(contentMarkdown, /## Chapter 2\n\nSecond ~~old~~ new\./);
  assert.match(contentMarkdown, /## End Notes\n\n> Thanks for reading\./);
  assert.doesNotMatch(contentMarkdown, /bad\(\)/);
  assert.doesNotMatch(contentMarkdown, /Download|Search|Archive Warning|Kudos/);
});

test('single chapter fallback still extracts body', () => {
  // Newer AO3 single-chapter pages render #chapters > h3.landmark + div.userstuff
  // without the `module` class and without a chapter-N wrapper.
  const html = `<div id="workskin"><div class="preface group"><h2 class="title heading">Solo</h2><h3 class="byline heading"><a rel="author">anon</a></h3></div><div id="chapters" role="article"><h3 class="landmark heading" id="work">Work Text:</h3><div class="userstuff"><p>Only text.</p></div></div></div>`;
  const { meta, contentMarkdown } = parseWorkHtml(html, { workId: '9' });
  assert.equal(meta.title, 'Solo');
  assert.deepEqual(meta.authors, ['anon']);
  assert.equal(contentMarkdown.trim(), '## Chapter 1\n\nOnly text.');

  const withModule = `<div id="workskin"><div class="preface group"><h2 class="title heading">Solo</h2><h3 class="byline heading"><a rel="author">anon</a></h3></div><div class="userstuff module" role="article"><h3 class="landmark heading">Chapter Text</h3><p>Module text.</p></div></div>`;
  assert.equal(parseWorkHtml(withModule, { workId: '10' }).contentMarkdown.trim(), '## Chapter 1\n\nModule text.');
});

test('parses series metadata, ordered works and pagination link', () => {
  const result = parseSeriesHtml(seriesFixture, {
    seriesId: '9001',
    pageUrl: 'https://archiveofourown.org/series/9001?view_adult=true',
  });
  assert.equal(result.meta.title, 'Test Series');
  assert.deepEqual(result.meta.creators, ['test_creator']);
  assert.equal(result.meta.begun, '2024-01-01');
  assert.equal(result.meta.updated, '2024-06-01');
  assert.equal(result.meta.summary, 'Series description text.');
  assert.equal(result.meta.notes, 'Series notes text.');
  assert.equal(result.meta.stats.words, 3000);
  assert.equal(result.meta.stats.works, 2);
  assert.equal(result.meta.stats.complete, false);
  assert.equal(result.meta.stats.bookmarks, 5);
  assert.deepEqual(
    result.works.map((work) => work.workId),
    ['111', '222'],
  );
  assert.equal(result.works[0].title, 'First Story');
  assert.deepEqual(result.works[0].authors, ['one']);
  assert.deepEqual(result.works[0].fandoms, ['Harbor Lights']);
  assert.equal(result.works[1].title, 'Second Story');
  assert.deepEqual(result.works[1].authors, ['two', 'three']);
  assert.equal(result.nextPageUrl, 'https://archiveofourown.org/series/9001?page=2');

  const page2 = `<div id="main"><h2 class="heading">Test Series</h2><dl class="series meta group"><dt>Creator:</dt><dd><a rel="author">test_creator</a></dd></dl><ul class="series work index group"><li id="work_333" class="work blurb"><div class="header module"><h4 class="heading"><a href="/works/333">Third Story</a> by <a rel="author">four</a></h4></div></li></ul></div>`;
  const second = parseSeriesHtml(page2, {
    seriesId: '9001',
    pageUrl: 'https://archiveofourown.org/series/9001?page=2',
  });
  assert.deepEqual(second.works.map((work) => work.workId), ['333']);
  assert.equal(second.works[0].title, 'Third Story');
  assert.equal(second.nextPageUrl, null);
});

test('series parser classifies error pages', () => {
  assert.throws(
    () => parseSeriesHtml('<html><body><div id="main"><p>Page Not Found</p></div></body></html>', { seriesId: '1' }),
    (error) => error.code === 'NOT_FOUND',
  );
  assert.throws(
    () => parseSeriesHtml('<html><body><div id="main"><p>Retry later, systems think you may be a robot</p></div></body></html>', { seriesId: '1' }),
    (error) => error.code === 'RATE_LIMITED',
  );
});

test('classifies restricted, missing, adult and rate-limited pages', () => {
  assert.throws(
    () =>
      parseWorkHtml(
        '<html><body><div id="main"><p>This work is only available to registered users of the Archive. To read it, please log in.</p></div></body></html>',
      ),
    (error) => error.code === 'LOGIN_REQUIRED',
  );
  assert.throws(
    () => parseWorkHtml('<html><body><div id="main"><h2>Page Not Found</h2><p>Sorry, we couldn\'t find the page.</p></div></body></html>'),
    (error) => error.code === 'NOT_FOUND',
  );
  assert.throws(
    () =>
      parseWorkHtml(
        '<html><body><div class="work"><p>This work could have adult content. If you continue, you have agreed to view it.</p><form><button>Yes, Continue</button></form></div></body></html>',
      ),
    (error) => error.code === 'UPSTREAM_ERROR',
  );
  assert.throws(
    () =>
      parseWorkHtml(
        '<html><body><p>Retry later: our systems think you may be a robot.</p></body></html>',
      ),
    (error) => error.code === 'RATE_LIMITED',
  );
  assert.throws(
    () => parseWorkHtml('<html><body><div id="workskin"><p>nothing here</p></div></body></html>'),
    (error) => error.code === 'PARSE_ERROR',
  );
});
