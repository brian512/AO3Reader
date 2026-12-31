/**
 * Export helpers for saved works.
 *
 * TXT export is a self-contained plain-text novel file: metadata header,
 * summary, author notes and all chapters (Markdown syntax stripped).
 * MD export is the Markdown version used by the WebUI copy/download action.
 * Pure functions so they can be unit-tested without I/O.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.js';

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function safeFilename(title, extension = 'txt', workId = 'work') {
  const ext = String(extension || 'txt').replace(/^\.+/, '') || 'txt';
  let base = String(title || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!base) base = `ao3-${workId}`;
  if (WINDOWS_RESERVED.test(base)) base = `ao3-${base}`;
  base = Array.from(base).slice(0, 80).join('').replace(/[. ]+$/g, '');
  if (!base) base = `ao3-${workId}`;
  return `${base}.${ext}`;
}

function inlineToPlain(line) {
  let text = line;
  text = text.replace(/`([^`]+)`/g, '$1');
  text = text.replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, alt) => (alt ? `[图片：${alt}]` : '[图片]'));
  text = text.replace(/\[([^\]]+)\]\((?:https?:\/\/|\/)[^)\s]+\)/g, '$1');
  text = text.replace(/\[image:\s*([^\]]+)\]/gi, '[图片：$1]');
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
  text = text.replace(/~~([^~]+)~~/g, '$1');
  text = text.replace(/\*([^*\n]+)\*/g, '$1');
  return text;
}

export function markdownToPlainText(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  for (let line of lines) {
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const cells = line
        .trim()
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split(/(?<!\\)\|/)
        .map((cell) => cell.replace(/\\\|/g, '|').trim());
      if (cells.length && cells.every((cell) => /^:?-{3,}:?$/.test(cell))) continue;
      out.push(cells.filter(Boolean).join('  '));
      continue;
    }
    if (/^#{1,6}\s+/.test(line)) {
      out.push(line.replace(/^#{1,6}\s+/, '').replace(/\s+#+\s*$/, ''));
      out.push('');
      continue;
    }
    if (/^---+\s*$/.test(line.trim())) {
      out.push('');
      continue;
    }
    line = line.replace(/^>\s?/, '');
    out.push(inlineToPlain(line));
  }
  return out
    .join('\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function workMetaLines(work) {
  const lines = [`《${work.title || 'Untitled'}》`];
  const authors = Array.isArray(work.authors) ? work.authors.filter(Boolean) : [];
  if (authors.length) lines.push(`作者：${authors.join(', ')}`);
  if (Array.isArray(work.fandoms) && work.fandoms.length) {
    lines.push(`原作：${work.fandoms.join(' / ')}`);
  }
  if (work.rating) lines.push(`分级：${work.rating}`);
  if (Array.isArray(work.warnings) && work.warnings.length) {
    lines.push(`预警：${work.warnings.join('；')}`);
  }
  if (Array.isArray(work.categories) && work.categories.length) {
    lines.push(`分类：${work.categories.join('；')}`);
  }
  if (Array.isArray(work.relationships) && work.relationships.length) {
    lines.push(`配对：${work.relationships.join('；')}`);
  }
  if (Array.isArray(work.characters) && work.characters.length) {
    lines.push(`角色：${work.characters.join('；')}`);
  }
  if (Array.isArray(work.tags) && work.tags.length) {
    lines.push(`标签：${work.tags.join('；')}`);
  }
  const info = [];
  if (work.language) info.push(`语言：${work.language}`);
  if (work.words != null) info.push(`字数：${work.words}`);
  if (work.chaptersText) info.push(`章节：${work.chaptersText}`);
  if (info.length) lines.push(info.join('  '));
  const dates = [];
  if (work.published) dates.push(`发布：${work.published}`);
  if (work.updated) dates.push(`更新：${work.updated}`);
  if (dates.length) lines.push(dates.join('  '));
  if (work.url) lines.push(`原文：${work.url}`);
  return lines;
}

export function workToTxt(work) {
  const parts = [workMetaLines(work).join('\n')];
  const summary = String(work.summary || '').trim();
  if (summary) parts.push(`【简介】\n${summary}`);
  const notes = String(work.notes || '').trim();
  if (notes) parts.push(`【作者注释】\n${notes}`);
  const body = markdownToPlainText(work.content || '');
  if (body) parts.push(`----------------------------------------\n\n${body}`);
  return `${parts.join('\n\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

export function workToMarkdown(work) {
  const title = work.title || 'Untitled';
  return `# ${title}\n\n${String(work.content || '').replace(/^\n+/, '')}`.trimEnd() + '\n';
}

export function exportWork(work, format = 'txt') {
  const type = String(format || 'txt').toLowerCase();
  if (type === 'txt') {
    return {
      format: 'txt',
      extension: 'txt',
      mime: 'text/plain; charset=utf-8',
      filename: safeFilename(work.title, 'txt', work.workId),
      content: workToTxt(work),
    };
  }
  if (type === 'md') {
    return {
      format: 'md',
      extension: 'md',
      mime: 'text/markdown; charset=utf-8',
      filename: safeFilename(work.title, 'md', work.workId),
      content: workToMarkdown(work),
    };
  }
  throw new AppError('INVALID_ARGUMENT', `Export format must be txt or md, got "${format}"`);
}

export async function writeExportFile(filePath, content) {
  const resolved = path.resolve(filePath);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await fs.writeFile(resolved, content, 'utf8');
  return resolved;
}
