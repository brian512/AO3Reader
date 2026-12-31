import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown, renderInline, escapeHtml } from '../public/markdown.js';

test('markdown renderer escapes HTML and blocks javascript links', () => {
  const html = renderMarkdown(
    '<script>alert(1)</script>\n\n[x](javascript:alert(1))\n\n[ok](https://example.org/a?b=1&c=2)\n\n[bad](https://e.com/"onmouseover="alert(1))',
  );
  assert.doesNotMatch(html, /<script/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /href="javascript:/);
  assert.match(html, /<a href="https:\/\/example\.org\/a\?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">ok<\/a>/);
  assert.doesNotMatch(html, /onmouseover="/);
  assert.match(html, /&quot;onmouseover=&quot;/);
  assert.equal(escapeHtml('<&>"\''), '&lt;&amp;&gt;&quot;&#39;');
});

test('markdown renderer handles headings, lists, quotes, tables and inline styles', () => {
  const md = [
    '## Chapter 1: Dock',
    '',
    'It was *cold* & **bold** with `code` and ~~old~~.',
    '',
    '> A quote.',
    '>',
    '> Second line.',
    '',
    '- One',
    '- Two',
    '',
    '1. First',
    '2. Second',
    '',
    '| Col A | Col B |',
    '| --- | --- |',
    '| 1 | a\\|b |',
    '',
    '---',
  ].join('\n');
  const html = renderMarkdown(md);
  assert.match(html, /<h3>Chapter 1: Dock<\/h3>/);
  assert.match(html, /<p>It was <em>cold<\/em> &amp; <strong>bold<\/strong> with <code>code<\/code> and <del>old<\/del>\.<\/p>/);
  assert.match(html, /<blockquote><p>A quote\.<\/p>\n<p>Second line\.<\/p><\/blockquote>/);
  assert.match(html, /<ul><li>One<\/li><li>Two<\/li><\/ul>/);
  assert.match(html, /<ol><li>First<\/li><li>Second<\/li><\/ol>/);
  assert.match(html, /<thead><tr><th>Col A<\/th><th>Col B<\/th><\/tr><\/thead>/);
  assert.match(html, /<td>a\|b<\/td>/);
  assert.match(html, /<hr>/);
});

test('markdown inline keeps line breaks inside paragraphs', () => {
  assert.match(renderMarkdown('line one\nline two'), /<p>line one<br>line two<\/p>/);
  assert.equal(renderInline('**a** and *b*'), '<strong>a</strong> and <em>b</em>');
});
