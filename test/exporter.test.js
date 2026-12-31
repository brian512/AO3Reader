import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  exportWork,
  markdownToPlainText,
  safeFilename,
  workToMarkdown,
  workToTxt,
  writeExportFile,
  seriesToTxt,
  seriesToMarkdown,
  exportSeries,
} from '../src/exporter.js';

const work = {
  workId: '123456',
  title: 'Paper Lanterns',
  authors: ['one', 'two'],
  fandoms: ['Harbor Lights', 'Original Work'],
  rating: 'Teen And Up Audiences',
  warnings: ['No Archive Warnings Apply'],
  categories: ['F/F'],
  relationships: ['A & B'],
  characters: ['Mira'],
  tags: ['Fluff', 'Night Market & Tea'],
  language: 'English',
  words: 1234,
  chaptersText: '2/3',
  published: '2024-05-01',
  updated: '2024-06-02',
  url: 'https://archiveofourown.org/works/123456',
  summary: 'First line. Second & more.',
  notes: 'Author note here.',
  content: [
    '## Chapter 1: The Dock',
    '',
    'It was *cold* & quiet.',
    '',
    '> A quote.',
    '',
    '- One',
    '- Two **bold**',
    '',
    'See [link](https://archiveofourown.org/works/1) and ![pic](https://example.org/p.png).',
    '',
    '| Col A | Col B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '## Chapter 2',
    '',
    'Second ~~old~~ new.',
    '',
    '## End Notes',
    '',
    '> Thanks for reading.',
    '',
  ].join('\n'),
};

test('markdownToPlainText strips markdown syntax for TXT export', () => {
  const text = markdownToPlainText(work.content);
  assert.match(text, /^Chapter 1: The Dock\n\nIt was cold & quiet\./);
  assert.match(text, /A quote\./);
  assert.match(text, /- One\n- Two bold/);
  assert.match(text, /See link and \[图片：pic\]\./);
  assert.match(text, /^Col A  Col B\n1  2$/m);
  assert.match(text, /Chapter 2\n\nSecond old new\./);
  assert.match(text, /Thanks for reading\./);
  assert.doesNotMatch(text, /##|\*\*|\*cold\*|~~|\(https?:\/\//);
  assert.doesNotMatch(text, /\| --- \|/);
});

test('workToTxt creates a complete plain-text novel with metadata, summary, notes and chapters', () => {
  const txt = workToTxt(work);
  assert.match(txt, /^《Paper Lanterns》\n作者：one, two\n/);
  assert.match(txt, /原作：Harbor Lights \/ Original Work/);
  assert.match(txt, /分级：Teen And Up Audiences/);
  assert.match(txt, /预警：No Archive Warnings Apply/);
  assert.match(txt, /标签：Fluff；Night Market & Tea/);
  assert.match(txt, /语言：English  字数：1234  章节：2\/3/);
  assert.match(txt, /发布：2024-05-01  更新：2024-06-02/);
  assert.match(txt, /原文：https:\/\/archiveofourown\.org\/works\/123456/);
  assert.match(txt, /【简介】\nFirst line\. Second & more\./);
  assert.match(txt, /【作者注释】\nAuthor note here\./);
  assert.match(txt, /-{40}\n\nChapter 1: The Dock/);
  assert.match(txt, /Chapter 2\n\nSecond old new\./);
  assert.match(txt, /Thanks for reading\./);
  assert.ok(txt.endsWith('\n'));
  assert.doesNotMatch(txt, /##|\*\*|\*cold\*|~~/);
});

test('workToMarkdown and exportWork return txt/md variants and validate format', () => {
  assert.equal(workToMarkdown(work).startsWith('# Paper Lanterns\n\n## Chapter 1'), true);
  const txt = exportWork(work);
  assert.equal(txt.format, 'txt');
  assert.equal(txt.filename, 'Paper Lanterns.txt');
  assert.equal(txt.mime, 'text/plain; charset=utf-8');
  const md = exportWork(work, 'md');
  assert.equal(md.format, 'md');
  assert.equal(md.filename, 'Paper Lanterns.md');
  assert.match(md.content, /^# Paper Lanterns\n\n## Chapter 1/);
  assert.throws(
    () => exportWork(work, 'pdf'),
    (error) => error.code === 'INVALID_ARGUMENT',
  );
});

test('safeFilename sanitizes cross-platform filenames and Windows reserved names', () => {
  assert.equal(safeFilename('Paper Lanterns', 'txt', '1'), 'Paper Lanterns.txt');
  assert.equal(safeFilename('a/b:c*?"<>|', 'txt', '1'), 'a_b_c______.txt');
  assert.equal(safeFilename('  .  ', 'txt', '99'), 'ao3-99.txt');
  assert.equal(safeFilename('CON', 'txt', '1'), 'ao3-CON.txt');
  assert.equal(safeFilename('lpt1', 'md', '1'), 'ao3-lpt1.md');
  assert.equal(safeFilename('中文标题 / 第二部', 'txt', '1'), '中文标题 _ 第二部.txt');
  const long = safeFilename('a'.repeat(200), 'txt', '1');
  assert.ok(Array.from(long).length <= 84);
  assert.ok(long.endsWith('.txt'));
});

test('writeExportFile creates parent directories and writes UTF-8 content', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao3r-export-'));
  try {
    const target = path.join(dir, 'nested', '作品.txt');
    const saved = await writeExportFile(target, '中文内容\n');
    assert.equal(saved, path.resolve(target));
    assert.equal(await fs.readFile(target, 'utf8'), '中文内容\n');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('seriesToTxt / exportSeries merge works in order with series header', () => {
  const first = { ...work, workId: '111', title: 'First Story', content: '## Chapter 1\n\nFirst body.\n' };
  const second = { ...work, workId: '222', title: 'Second Story', content: '## Chapter 1\n\nSecond body.\n' };
  const series = {
    seriesId: '9001',
    title: 'Test Series',
    creators: ['creator'],
    summary: 'Series summary.',
    notes: 'Series notes.',
    begun: '2024-01-01',
    updated: '2024-06-01',
    url: 'https://archiveofourown.org/series/9001',
  };
  const txt = seriesToTxt(series, [first, second]);
  assert.match(txt, /^《Test Series》\n作者：creator\n作品数：2/);
  assert.match(txt, /【系列简介】\nSeries summary\./);
  assert.match(txt, /【系列注释】\nSeries notes\./);
  assert.match(txt, /【第 1 \/ 2 篇】[\s\S]*《First Story》[\s\S]*First body\./);
  assert.match(txt, /【第 2 \/ 2 篇】[\s\S]*《Second Story》[\s\S]*Second body\./);
  assert.ok(txt.indexOf('First Story') < txt.indexOf('Second Story'));
  const md = seriesToMarkdown(series, [first, second]);
  assert.match(md, /^# 系列：Test Series/);
  assert.ok(md.indexOf('# First Story') < md.indexOf('# Second Story'));
  const exported = exportSeries(series, [first, second], 'txt');
  assert.equal(exported.format, 'txt');
  assert.equal(exported.filename, 'Test Series.txt');
  assert.equal(exported.content, txt);
  assert.throws(() => exportSeries(series, [first], 'pdf'), (error) => error.code === 'INVALID_ARGUMENT');
});
