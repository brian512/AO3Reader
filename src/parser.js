/**
 * AO3 work page parser.
 *
 * The page is parsed into a tiny DOM with zero dependencies, then converted to:
 *   - structured metadata (title, authors, tags, stats, dates, summary, notes)
 *   - one Markdown string containing all chapters (and work end notes)
 *
 * Only public work pages served by archiveofourown.org are expected here.
 */
import { AppError } from './errors.js';
import { AO3_ORIGIN } from './url.js';

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);

const SKIP_TAGS = new Set([
  'script', 'style', 'noscript', 'template', 'head', 'title', 'meta', 'link',
  'svg', 'canvas', 'iframe', 'object', 'embed', 'button', 'form', 'input',
  'select', 'textarea', 'option', 'audio', 'video', 'map', 'area', 'source', 'track',
]);

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  ndash: '\u2013', mdash: '\u2014', hellip: '\u2026',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d',
  laquo: '\u00ab', raquo: '\u00bb', copy: '\u00a9', reg: '\u00ae', trade: '\u2122',
  times: '\u00d7', divide: '\u00f7', middot: '\u00b7', bull: '\u2022',
  deg: '\u00b0', plusmn: '\u00b1', frac12: '\u00bd', sup2: '\u00b2', sup3: '\u00b3',
  ensp: '\u2002', emsp: '\u2003', thinsp: '\u2009', zwj: '\u200d', zwnj: '\u200c',
};

export function decodeEntities(input) {
  return String(input ?? '').replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (full, body) => {
    if (body[0] === '#') {
      const isHex = body[1] === 'x' || body[1] === 'X';
      const value = Number.parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
      if (!Number.isFinite(value) || value <= 0 || value > 0x10ffff) return full;
      try {
        return String.fromCodePoint(value);
      } catch {
        return full;
      }
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named !== undefined ? named : full;
  });
}

function parseAttrs(text) {
  const attrs = {};
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /[\s/]/.test(text[i])) i += 1;
    if (i >= text.length) break;
    const nameStart = i;
    while (i < text.length && !/[\s=/>]/.test(text[i])) i += 1;
    const name = text.slice(nameStart, i).toLowerCase();
    if (!name) {
      i += 1;
      continue;
    }
    while (i < text.length && /\s/.test(text[i])) i += 1;
    let value = '';
    if (text[i] === '=') {
      i += 1;
      while (i < text.length && /\s/.test(text[i])) i += 1;
      if (text[i] === '"' || text[i] === "'") {
        const quote = text[i];
        i += 1;
        const valueStart = i;
        while (i < text.length && text[i] !== quote) i += 1;
        value = text.slice(valueStart, i);
        if (text[i] === quote) i += 1;
      } else {
        const valueStart = i;
        while (i < text.length && !/[\s>]/.test(text[i])) i += 1;
        value = text.slice(valueStart, i);
      }
    }
    attrs[name] = decodeEntities(value);
  }
  return attrs;
}

/**
 * Tolerant HTML -> lightweight DOM.
 * Node shapes:
 *   { type: 'root', children }
 *   { type: 'element', tag, attrs, children, parent }
 *   { type: 'text', text }
 */
export function parseHtml(html) {
  const src = String(html ?? '');
  const root = { type: 'root', children: [], parent: null };
  const stack = [root];
  const current = () => stack[stack.length - 1];
  const pushText = (text) => {
    if (text) current().children.push({ type: 'text', text });
  };

  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt === -1) {
      pushText(decodeEntities(src.slice(i)));
      break;
    }
    if (lt > i) pushText(decodeEntities(src.slice(i, lt)));

    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      i = end === -1 ? src.length : end + 3;
      continue;
    }
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      pushText(src.slice(lt + 9, end === -1 ? src.length : end));
      i = end === -1 ? src.length : end + 3;
      continue;
    }
    if (src[lt + 1] === '!' || src[lt + 1] === '?') {
      const end = src.indexOf('>', lt + 2);
      i = end === -1 ? src.length : end + 1;
      continue;
    }
    if (src[lt + 1] === '/') {
      const closeMatch = /^<\/([a-zA-Z][a-zA-Z0-9:-]*)\s*>/.exec(src.slice(lt));
      if (!closeMatch) {
        pushText('<');
        i = lt + 1;
        continue;
      }
      const tag = closeMatch[1].toLowerCase();
      for (let k = stack.length - 1; k >= 1; k -= 1) {
        if (stack[k].tag === tag) {
          stack.length = k;
          break;
        }
      }
      i = lt + closeMatch[0].length;
      continue;
    }

    const openMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/.exec(src.slice(lt));
    if (!openMatch) {
      pushText('<');
      i = lt + 1;
      continue;
    }
    const tag = openMatch[1].toLowerCase();
    const attrText = openMatch[2] || '';
    const el = {
      type: 'element',
      tag,
      attrs: parseAttrs(attrText),
      children: [],
      parent: current(),
    };
    current().children.push(el);
    i = lt + openMatch[0].length;

    if (tag === 'script' || tag === 'style') {
      const endRe = new RegExp(`</${tag}\\s*>`, 'i');
      const rest = src.slice(i);
      const endMatch = endRe.exec(rest);
      i = endMatch ? i + endMatch.index + endMatch[0].length : src.length;
      continue;
    }
    const selfClosing = /\/\s*$/.test(attrText) || VOID_TAGS.has(tag);
    if (!selfClosing) stack.push(el);
  }
  return root;
}

export function hasClass(node, className) {
  if (!node || node.type !== 'element') return false;
  return String(node.attrs?.class || '').split(/\s+/).includes(className);
}

export function findAll(root, predicate) {
  const out = [];
  const visit = (node) => {
    for (const child of node?.children || []) {
      if (child.type !== 'element') {
        visit(child);
        continue;
      }
      if (predicate(child)) out.push(child);
      visit(child);
    }
  };
  visit(root);
  return out;
}

export function findFirst(root, predicate) {
  const visit = (node) => {
    for (const child of node?.children || []) {
      if (child.type !== 'element') {
        const nested = visit(child);
        if (nested) return nested;
        continue;
      }
      if (predicate(child)) return child;
      const nested = visit(child);
      if (nested) return nested;
    }
    return null;
  };
  return visit(root);
}

function isSkippedElement(node) {
  if (!node || node.type !== 'element') return false;
  if (SKIP_TAGS.has(node.tag)) return true;
  if (hasClass(node, 'landmark')) return true;
  if (node.tag === 'h3' && hasClass(node, 'heading')) return true;
  if (node.attrs?.hidden !== undefined) return true;
  const style = String(node.attrs?.style || '').toLowerCase().replace(/\s+/g, '');
  if (style.includes('display:none')) return true;
  return false;
}

/**
 * Plain text of a node. By default whitespace is collapsed to single spaces,
 * suitable for metadata fields.
 */
export function textOf(node, options = {}) {
  const { preserveWhitespace = false, skipHeadings = false } = options;
  const parts = [];
  const visit = (n) => {
    if (!n) return;
    if (n.type === 'text') {
      parts.push(n.text);
      return;
    }
    if (n.type !== 'element' && n.type !== 'root') return;
    if (n.type === 'element') {
      if (SKIP_TAGS.has(n.tag) || hasClass(n, 'landmark')) return;
      if (skipHeadings && (n.tag === 'h1' || n.tag === 'h2' || n.tag === 'h3' || n.tag === 'h4') && hasClass(n, 'heading')) {
        return;
      }
      if (n.tag === 'br') {
        parts.push(' ');
        return;
      }
    }
    for (const child of n.children || []) visit(child);
  };
  visit(node);
  let text = parts.join('');
  if (!preserveWhitespace) {
    text = text.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  }
  return text;
}

function rawTextOf(node) {
  const parts = [];
  const visit = (n) => {
    if (!n) return;
    if (n.type === 'text') parts.push(n.text);
    else for (const child of n.children || []) visit(child);
  };
  visit(node);
  return parts.join('');
}

function absoluteHref(href, baseUrl) {
  const value = String(href || '').trim();
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith('//')) return `https:${value}`;
  if (value.startsWith('/')) {
    try {
      return new URL(value, baseUrl).href;
    } catch {
      return `${AO3_ORIGIN}${value}`;
    }
  }
  return '';
}

/**
 * Render an AO3 content subtree as Markdown.
 */
export function htmlToMarkdown(root, { baseUrl = AO3_ORIGIN } = {}) {
  const ctx = { baseUrl };

  function renderChildren(node) {
    let out = '';
    for (const child of node?.children || []) out += render(child);
    return out;
  }

  function renderList(node, depth = 0) {
    const ordered = node.tag === 'ol';
    let index = 1;
    let out = '\n\n';
    for (const child of node.children || []) {
      if (child.type !== 'element' || child.tag !== 'li') continue;
      const inlineParts = [];
      const nestedLists = [];
      for (const part of child.children || []) {
        if (part.type === 'element' && (part.tag === 'ul' || part.tag === 'ol')) {
          nestedLists.push(part);
        } else {
          inlineParts.push(render(part));
        }
      }
      const text = inlineParts
        .join('')
        .replace(/\u00a0/g, ' ')
        .replace(/[ \t]+/g, ' ')
        .replace(/\s*\n\s*/g, ' ')
        .trim();
      const marker = ordered ? `${index}. ` : '- ';
      if (text) {
        index += 1;
        out += `${'  '.repeat(depth)}${marker}${text}\n`;
      }
      for (const nested of nestedLists) {
        out += `${renderList(nested, depth + 1).replace(/^\n+|\n+$/g, '')}\n`;
      }
    }
    return `${out}\n`;
  }

  function renderTable(node) {
    const rows = findAll(node, (n) => n.tag === 'tr');
    if (!rows.length) return '';
    const lines = [];
    let headerDone = false;
    for (let r = 0; r < rows.length; r += 1) {
      const cells = (rows[r].children || []).filter(
        (c) => c.type === 'element' && (c.tag === 'td' || c.tag === 'th'),
      );
      if (!cells.length) continue;
      const values = cells.map((cell) =>
        renderChildren(cell).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim(),
      );
      lines.push(`| ${values.join(' | ')} |`);
      if (!headerDone && r === 0 && cells.every((c) => c.tag === 'th')) {
        lines.push(`| ${values.map(() => '---').join(' | ')} |`);
        headerDone = true;
      }
    }
    if (!lines.length) return '';
    return `\n\n${lines.join('\n')}\n\n`;
  }

  function renderDl(node) {
    let out = '\n\n';
    for (const child of node.children || []) {
      if (child.type !== 'element') continue;
      if (child.tag === 'dt') {
        const text = renderChildren(child).replace(/\s+/g, ' ').trim();
        if (text) out += `**${text}**\n`;
      } else if (child.tag === 'dd') {
        const text = renderChildren(child).replace(/\n{2,}/g, '\n').trim();
        if (text) out += `${text}\n`;
      }
    }
    return `${out}\n`;
  }

  function render(node) {
    if (!node) return '';
    if (node.type === 'text') return node.text.replace(/\u00a0/g, ' ').replace(/[\t\n\r ]+/g, ' ');
    if (node.type === 'root') return renderChildren(node);
    if (node.type !== 'element') return '';
    if (isSkippedElement(node)) return '';

    const tag = node.tag;
    switch (tag) {
      case 'br':
        return '\n';
      case 'hr':
        return '\n\n---\n\n';
      case 'p': {
        const inner = renderChildren(node).trim();
        return inner ? `\n\n${inner}\n\n` : '\n\n';
      }
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6': {
        const level = Number(tag[1]);
        const inner = renderChildren(node).replace(/\s+/g, ' ').trim();
        return inner ? `\n\n${'#'.repeat(level)} ${inner}\n\n` : '';
      }
      case 'blockquote': {
        const inner = renderChildren(node).trim();
        const quoted = inner
          .split('\n')
          .map((line) => (line.trim() ? `> ${line.trim()}` : '>'))
          .join('\n');
        return `\n\n${quoted}\n\n`;
      }
      case 'ul':
      case 'ol':
        return renderList(node);
      case 'li':
        return renderChildren(node).trim();
      case 'pre': {
        const raw = rawTextOf(node).replace(/\r\n?/g, '\n').replace(/\n+$/g, '');
        return `\n\n\`\`\`\n${raw}\n\`\`\`\n\n`;
      }
      case 'code': {
        const inner = textOf(node, { preserveWhitespace: true }).trim();
        return inner ? `\`${inner.replace(/`/g, '\\`')}\`` : '';
      }
      case 'em':
      case 'i': {
        const inner = renderChildren(node).replace(/\s+/g, ' ').trim();
        return inner ? `*${inner}*` : '';
      }
      case 'strong':
      case 'b': {
        const inner = renderChildren(node).replace(/\s+/g, ' ').trim();
        return inner ? `**${inner}**` : '';
      }
      case 's':
      case 'strike':
      case 'del': {
        const inner = renderChildren(node).replace(/\s+/g, ' ').trim();
        return inner ? `~~${inner}~~` : '';
      }
      case 'a': {
        const inner = renderChildren(node).replace(/\s+/g, ' ').trim();
        if (!inner) return '';
        const href = absoluteHref(node.attrs?.href, ctx.baseUrl);
        return href ? `[${inner}](${href})` : inner;
      }
      case 'img': {
        const alt = textOf(node);
        return alt ? `[image: ${alt}]` : '';
      }
      case 'table':
        return renderTable(node);
      case 'dl':
        return renderDl(node);
      case 'dt': {
        const text = renderChildren(node).replace(/\s+/g, ' ').trim();
        return text ? `\n\n**${text}**\n\n` : '';
      }
      case 'dd': {
        const text = renderChildren(node).trim();
        return text ? `\n\n${text}\n\n` : '';
      }
      case 'div':
      case 'section':
      case 'article':
      case 'main':
      case 'aside':
      case 'header':
      case 'footer':
      case 'figure':
      case 'figcaption':
      case 'details':
      case 'summary':
      case 'center':
      case 'address':
      case 'hgroup': {
        const inner = renderChildren(node).trim();
        return inner ? `\n\n${inner}\n\n` : '';
      }
      default:
        return renderChildren(node);
    }
  }

  return normalizeMarkdown(render(root));
}

function normalizeMarkdown(markdown) {
  let out = String(markdown || '').replace(/\r\n?/g, '\n');
  out = out
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n');
  out = out.replace(/[ \t]+\n/g, '\n');
  out = out.replace(/\n{3,}/g, '\n\n');
  return out.trim();
}

function parseNumber(text) {
  const match = String(text || '').replace(/,/g, '').match(/\d+/);
  return match ? Number.parseInt(match[0], 10) : null;
}

function uniqueList(items) {
  const seen = new Set();
  const out = [];
  for (const raw of items) {
    const value = String(raw || '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function collectTagList(dd) {
  const tagNodes = findAll(dd, (n) => hasClass(n, 'tag'));
  const values = tagNodes.map((n) => textOf(n)).filter(Boolean);
  if (values.length) return uniqueList(values);
  const text = textOf(dd);
  if (!text) return [];
  return uniqueList(text.split(/\s*,\s*/));
}

function collectAuthors(preface, workskin) {
  const byline =
    findFirst(preface, (n) => hasClass(n, 'byline')) ||
    findFirst(workskin, (n) => hasClass(n, 'byline'));
  if (byline) {
    const links = findAll(
      byline,
      (n) => n.tag === 'a' && String(n.attrs?.rel || '').split(/\s+/).includes('author'),
    );
    const linked = links.map((n) => textOf(n)).filter(Boolean);
    if (linked.length) return uniqueList(linked);
    const text = textOf(byline);
    if (text) return uniqueList(text.split(/\s*,\s*/));
  }
  const fallback = findAll(
    workskin,
    (n) => n.tag === 'a' && String(n.attrs?.rel || '').split(/\s+/).includes('author'),
  )
    .map((n) => textOf(n))
    .filter(Boolean);
  return uniqueList(fallback);
}

function collectStats(container) {
  const stats = {};
  const statsDl =
    (container && findFirst(container, (n) => n.tag === 'dl' && hasClass(n, 'stats'))) || null;
  if (!statsDl) return stats;
  let pendingKey = null;
  for (const child of statsDl.children || []) {
    if (child.type !== 'element') continue;
    if (child.tag === 'dt') {
      const tokens = String(child.attrs?.class || '').split(/\s+/);
      pendingKey = ['published', 'status', 'words', 'chapters', 'comments', 'kudos', 'bookmarks', 'hits'].find(
        (k) => tokens.includes(k),
      ) || null;
    } else if (child.tag === 'dd' && pendingKey) {
      const value = textOf(child);
      if (pendingKey === 'published') stats.published = value;
      else if (pendingKey === 'status') stats.updated = value;
      else if (pendingKey === 'words') stats.words = parseNumber(value);
      else if (pendingKey === 'chapters') stats.chaptersText = value;
      else stats[pendingKey] = parseNumber(value);
      pendingKey = null;
    }
  }
  return stats;
}

function collectWorkMeta(metaDl) {
  const result = {
    rating: '',
    warnings: [],
    fandoms: [],
    categories: [],
    relationships: [],
    characters: [],
    tags: [],
    language: '',
    stats: {},
  };
  if (!metaDl) return result;

  let pending = null;
  for (const child of metaDl.children || []) {
    if (child.type !== 'element') continue;
    if (child.tag === 'dt') {
      const tokens = String(child.attrs?.class || '').split(/\s+/);
      pending =
        ['rating', 'warning', 'fandom', 'relationship', 'character', 'freeform', 'category', 'language', 'stats'].find(
          (k) => tokens.includes(k),
        ) || null;
      continue;
    }
    if (child.tag !== 'dd' || !pending) continue;
    switch (pending) {
      case 'rating': {
        const values = collectTagList(child);
        result.rating = values[0] || textOf(child);
        break;
      }
      case 'warning':
        result.warnings = collectTagList(child);
        break;
      case 'fandom':
        result.fandoms = collectTagList(child);
        break;
      case 'relationship':
        result.relationships = collectTagList(child);
        break;
      case 'character':
        result.characters = collectTagList(child);
        break;
      case 'freeform':
        result.tags = collectTagList(child);
        break;
      case 'category':
        result.categories = collectTagList(child);
        break;
      case 'language':
        result.language = textOf(child);
        break;
      case 'stats':
        result.stats = collectStats(child);
        break;
      default:
        break;
    }
    pending = null;
  }
  return result;
}

function detectUnavailablePage(dom, pageText) {
  const lower = pageText.toLowerCase();
  if (
    /systems think you may be a robot|too many requests|rate limit exceeded|retry later/.test(lower)
  ) {
    throw new AppError('RATE_LIMITED', 'AO3 is rate limiting this client (robot/429 page returned). Cooling down.');
  }
  if (
    /only available to registered users|restricted to registered users|this work is restricted|log in to read/.test(
      lower,
    )
  ) {
    throw new AppError(
      'LOGIN_REQUIRED',
      'This work is restricted to logged-in users; the tool only reads public works without logging in.',
    );
  }
  if (/could have adult content|adult content warning/.test(lower) && /proceed|continue/.test(lower)) {
    throw new AppError(
      'UPSTREAM_ERROR',
      'AO3 returned the adult-content confirmation page instead of the work.',
    );
  }
  if (
    /page not found|sorry, we couldn't find|couldn't find the page you were looking for|this work has been deleted/.test(
      lower,
    )
  ) {
    throw new AppError('NOT_FOUND', 'AO3 work not found (removed, deleted or never existed).');
  }
}

function detectNoChapterBody(dom) {
  const pageText = textOf(dom);
  const lower = pageText.toLowerCase();
  if (/systems think you may be a robot|too many requests|rate limit exceeded|retry later/.test(lower)) {
    throw new AppError('RATE_LIMITED', 'AO3 is rate limiting this client (robot/429 page returned). Cooling down.');
  }
  if (/only available to registered users|restricted to registered users|log in to read/.test(lower)) {
    throw new AppError(
      'LOGIN_REQUIRED',
      'This work is restricted to logged-in users; the tool only reads public works without logging in.',
    );
  }
  throw new AppError('PARSE_ERROR', 'AO3 page did not contain readable chapter content.');
}

function extractSectionText(el) {
  if (!el) return '';
  return textOf(el, { skipHeadings: true });
}

function buildMetaFromPage(dom, { workId }) {
  const workskin = findFirst(dom, (n) => n.attrs?.id === 'workskin');
  const titleEl =
    findFirst(workskin || dom, (n) => n.tag === 'h2' && hasClass(n, 'title')) ||
    findFirst(workskin || dom, (n) => hasClass(n, 'title'));
  const titleNode = findFirst(dom, (n) => n.tag === 'title');
  const docTitle = titleNode ? rawTextOf(titleNode).replace(/\s*\[Archive of Our Own\]\s*$/i, '').trim() : '';
  const title = (titleEl ? textOf(titleEl) : docTitle || '').trim();
  return { workskin, titleEl, title };
}

/**
 * Parse an AO3 work page HTML string.
 * @returns {{ meta: object, chapters: Array<{index:number,title:string,chars:number}>, contentMarkdown: string }}
 */
export function parseWorkHtml(html, { workId = '' } = {}) {
  const dom = parseHtml(html);
  const pageText = textOf(dom);
  const { workskin, titleEl, title } = buildMetaFromPage(dom, { workId });

  if (!workskin) {
    detectUnavailablePage(dom, pageText);
    throw new AppError(
      'PARSE_ERROR',
      'AO3 page did not contain the work container (unexpected layout or non-work page).',
    );
  }

  const metaDl =
    findFirst(workskin, (n) => n.tag === 'dl' && hasClass(n, 'work') && hasClass(n, 'meta')) ||
    findFirst(dom, (n) => n.tag === 'dl' && hasClass(n, 'work') && hasClass(n, 'meta'));
  const preface =
    findFirst(workskin, (n) => n.tag === 'div' && hasClass(n, 'preface')) || workskin;
  const headerMeta = collectWorkMeta(metaDl);
  const authors = collectAuthors(preface, workskin);
  const summaryEl = findFirst(preface, (n) => hasClass(n, 'summary'));
  const summary = extractSectionText(summaryEl);
  const startNotesEl = findFirst(preface, (n) => hasClass(n, 'notes'));
  const startNotes = extractSectionText(startNotesEl);
  const endNotesEl = findFirst(workskin, (n) => n.attrs?.id === 'work_endnotes');
  const endNotes = extractSectionText(endNotesEl);
  const endNotesMarkdown = endNotesEl ? htmlToMarkdown(endNotesEl, { baseUrl: AO3_ORIGIN }) : '';

  const chaptersRoot = findFirst(workskin, (n) => n.attrs?.id === 'chapters') || workskin;
  const chapterNodes = findAll(
    chaptersRoot,
    (n) => hasClass(n, 'chapter') && /^chapter-\d+$/.test(String(n.attrs?.id || '')),
  );

  const chapterRecords = [];
  const chapterParts = [];
  if (chapterNodes.length) {
    chapterNodes.forEach((chapterNode, idx) => {
      const chapterTitleEl = findFirst(chapterNode, (n) => hasClass(n, 'title'));
      let chapterTitle = chapterTitleEl ? textOf(chapterTitleEl) : '';
      if (/^chapter text$/i.test(chapterTitle)) chapterTitle = '';
      if (!chapterTitle) chapterTitle = `Chapter ${idx + 1}`;
      const contentEl = findFirst(
        chapterNode,
        (n) => hasClass(n, 'userstuff') && hasClass(n, 'module'),
      );
      const body = contentEl ? htmlToMarkdown(contentEl, { baseUrl: AO3_ORIGIN }) : '';
      if (body) {
        chapterParts.push(`## ${chapterTitle}\n\n${body}`);
      } else {
        chapterParts.push(`## ${chapterTitle}`);
      }
      chapterRecords.push({ index: idx + 1, title: chapterTitle, chars: body.length });
    });
  } else {
    // Single-chapter works have no <div class="chapter" id="chapter-N">;
    // AO3 renders the body directly as #chapters > h3.landmark + div.userstuff
    // (older/multi-chapter bodies also carry the `module` class).
    const contentEl =
      findFirst(chaptersRoot, (n) => hasClass(n, 'userstuff') && hasClass(n, 'module')) ||
      findFirst(chaptersRoot, (n) => hasClass(n, 'userstuff'));
    if (contentEl) {
      const body = htmlToMarkdown(contentEl, { baseUrl: AO3_ORIGIN });
      if (body) {
        const fallbackTitle = chapterTitleFromSingle(chaptersRoot) || 'Chapter 1';
        chapterParts.push(`## ${fallbackTitle}\n\n${body}`);
        chapterRecords.push({ index: 1, title: fallbackTitle, chars: body.length });
      }
    }
  }

  if (!chapterRecords.length) {
    detectNoChapterBody(dom);
    throw new AppError('PARSE_ERROR', 'AO3 page had a work header but no readable chapter body.');
  }

  if (endNotesMarkdown) {
    chapterParts.push(`## End Notes\n\n${endNotesMarkdown}`);
  }

  const contentMarkdown = normalizeMarkdown(chapterParts.join('\n\n')) + '\n';
  const stats = headerMeta.stats || {};
  const chaptersText = stats.chaptersText || '';
  const [publishedCountRaw, totalCountRaw] = chaptersText.split('/');
  const totalChapters = /^\d+$/.test(String(totalCountRaw || '').trim())
    ? Number.parseInt(totalCountRaw, 10)
    : null;
  const displayedChapters = /^\d+$/.test(String(publishedCountRaw || '').trim())
    ? Number.parseInt(publishedCountRaw, 10)
    : null;

  const meta = {
    workId: String(workId || ''),
    title: title || 'Untitled',
    authors,
    fandoms: headerMeta.fandoms,
    rating: headerMeta.rating,
    warnings: headerMeta.warnings,
    categories: headerMeta.categories,
    relationships: headerMeta.relationships,
    characters: headerMeta.characters,
    tags: headerMeta.tags,
    language: headerMeta.language,
    words: stats.words ?? null,
    chaptersText: chaptersText || `${chapterRecords.length}`,
    chapterCount: chapterRecords.length,
    publishedChapters: displayedChapters,
    totalChapters,
    published: stats.published || '',
    updated: stats.updated || '',
    summary,
    notes: startNotes,
    endNotes,
    stats: {
      comments: stats.comments ?? null,
      kudos: stats.kudos ?? null,
      bookmarks: stats.bookmarks ?? null,
      hits: stats.hits ?? null,
    },
    chapterList: chapterRecords,
  };

  return { meta, chapters: chapterRecords, contentMarkdown };
}

function chapterTitleFromSingle(root) {
  const titleEl = findFirst(
    root,
    (n) => n.tag === 'h3' && hasClass(n, 'title') && !hasClass(n, 'landmark'),
  );
  if (!titleEl) return '';
  const text = textOf(titleEl);
  return /^chapter text$/i.test(text) ? '' : text;
}

function relHas(node, token) {
  return String(node?.attrs?.rel || '')
    .split(/\s+/)
    .includes(token);
}

function isInsidePagination(node) {
  let parent = node?.parent || null;
  let depth = 0;
  while (parent && depth < 8) {
    if (parent.type === 'element') {
      const tokens = String(parent.attrs?.class || '').split(/\s+/);
      if (tokens.includes('pagination') || tokens.includes('pager')) return true;
    }
    parent = parent.parent || null;
    depth += 1;
  }
  return false;
}

function findSeriesNextPageUrl(dom, pageUrl, seriesId) {
  const anchors = findAll(dom, (n) => n.tag === 'a' && Boolean(n.attrs?.href));
  const isNextSignal = (a) => {
    const classes = String(a.attrs?.class || '');
    const relTokens = String(a.attrs?.rel || '').split(/\s+/);
    const text = textOf(a).trim();
    return (
      relTokens.includes('next') ||
      /(^|\s)(next|next_page)(\s|$)/i.test(classes) ||
      /^(next|下一页|下一頁)\b/i.test(text) ||
      /[›»]/.test(text)
    );
  };

  let href = '';
  const paginationAnchors = anchors.filter((a) => isInsidePagination(a) || isNextSignal(a));
  const nextAnchor = paginationAnchors.find(isNextSignal);
  if (nextAnchor) {
    href = nextAnchor.attrs.href;
  } else {
    let current = 1;
    try {
      current = Number.parseInt(new URL(pageUrl).searchParams.get('page') || '1', 10) || 1;
    } catch {
      current = 1;
    }
    const candidates = [];
    for (const anchor of paginationAnchors) {
      try {
        const resolved = new URL(anchor.attrs.href, pageUrl);
        if (resolved.hostname !== 'archiveofourown.org' && resolved.hostname !== 'www.archiveofourown.org') {
          continue;
        }
        if (resolved.pathname !== `/series/${seriesId}` && resolved.pathname !== `/series/${seriesId}/`) {
          continue;
        }
        const page = Number.parseInt(resolved.searchParams.get('page') || '', 10);
        if (Number.isFinite(page) && page > current) {
          candidates.push({ page, url: resolved.href });
        }
      } catch {
        // ignore malformed href
      }
    }
    candidates.sort((a, b) => a.page - b.page);
    if (candidates.length) href = candidates[0].url;
  }
  if (!href) return null;
  try {
    const resolved = new URL(href, pageUrl);
    if (resolved.hostname !== 'archiveofourown.org' && resolved.hostname !== 'www.archiveofourown.org') {
      return null;
    }
    if (resolved.pathname !== `/series/${seriesId}` && resolved.pathname !== `/series/${seriesId}/`) {
      return null;
    }
    if (resolved.href === pageUrl) return null;
    return resolved.href;
  } catch {
    return null;
  }
}

/**
 * Parse an AO3 series page (one listing page).
 * Returns ordered works as displayed by AO3 (series order) plus next page URL
 * if the listing is paginated.
 */
export function parseSeriesHtml(html, { seriesId = '', pageUrl = AO3_ORIGIN } = {}) {
  const dom = parseHtml(html);
  const pageText = textOf(dom);
  const main = findFirst(dom, (n) => n.attrs?.id === 'main') || dom;
  const heading =
    findFirst(main, (n) => n.tag === 'h2' && hasClass(n, 'heading')) ||
    findFirst(main, (n) => n.tag === 'h1');
  const metaDl = findFirst(
    dom,
    (n) => n.tag === 'dl' && hasClass(n, 'series') && hasClass(n, 'meta'),
  );
  if (!metaDl && !heading) {
    detectUnavailablePage(dom, pageText);
    throw new AppError('PARSE_ERROR', 'AO3 page did not contain a series record.');
  }

  let title = heading ? textOf(heading) : '';
  if (!title) {
    const titleNode = findFirst(dom, (n) => n.tag === 'title');
    title = titleNode
      ? rawTextOf(titleNode).replace(/\s*\[Archive of Our Own\]\s*$/i, '').trim()
      : '';
  }

  const meta = {
    title: title || `Series ${seriesId}`,
    creators: [],
    summary: '',
    notes: '',
    begun: '',
    updated: '',
    stats: { words: null, works: null, complete: null, bookmarks: null },
  };

  if (metaDl) {
    let pending = '';
    for (const child of metaDl.children || []) {
      if (child.type !== 'element') continue;
      if (child.tag === 'dt') {
        pending = textOf(child).replace(/:\s*$/, '').trim().toLowerCase();
        continue;
      }
      if (child.tag !== 'dd' || !pending) continue;
      if (pending.startsWith('creator')) {
        const links = findAll(
          child,
          (n) => n.tag === 'a' && (relHas(n, 'author') || String(n.attrs?.href || '').startsWith('/users/')),
        );
        const names = links.map((n) => textOf(n)).filter(Boolean);
        meta.creators = names.length ? uniqueList(names) : uniqueList(textOf(child).split(/\s*,\s*/));
      } else if (pending.includes('begun')) {
        meta.begun = textOf(child);
      } else if (pending.includes('updated')) {
        meta.updated = textOf(child);
      } else if (pending === 'description') {
        meta.summary = textOf(child);
      } else if (pending === 'notes') {
        meta.notes = textOf(child);
      } else if (pending === 'stats') {
        const statsDl = findFirst(child, (n) => n.tag === 'dl' && hasClass(n, 'stats'));
        if (statsDl) {
          let statKey = '';
          for (const statChild of statsDl.children || []) {
            if (statChild.type !== 'element') continue;
            if (statChild.tag === 'dt') {
              const tokens = String(statChild.attrs?.class || '').split(/\s+/);
              const label = textOf(statChild).toLowerCase();
              if (tokens.includes('words') || label.startsWith('words')) statKey = 'words';
              else if (tokens.includes('works') || label.startsWith('works')) statKey = 'works';
              else if (label.startsWith('complete')) statKey = 'complete';
              else if (tokens.includes('bookmarks') || label.startsWith('bookmarks')) statKey = 'bookmarks';
              else statKey = '';
              continue;
            }
            if (statChild.tag !== 'dd' || !statKey) continue;
            const value = textOf(statChild);
            if (statKey === 'words') meta.stats.words = parseNumber(value);
            else if (statKey === 'works') meta.stats.works = parseNumber(value);
            else if (statKey === 'complete') meta.stats.complete = /^(yes|true|complete)\b/i.test(value);
            else if (statKey === 'bookmarks') meta.stats.bookmarks = parseNumber(value);
            statKey = '';
          }
        }
      }
      pending = '';
    }
  }

  const worksContainer =
    findFirst(
      dom,
      (n) =>
        (n.tag === 'ul' || n.tag === 'ol') && hasClass(n, 'series') && hasClass(n, 'work'),
    ) || dom;
  const workNodes = findAll(
    worksContainer,
    (n) => n.tag === 'li' && /^work_\d+$/.test(String(n.attrs?.id || '')),
  );
  const works = [];
  const seen = new Set();
  for (const node of workNodes) {
    const workId = String(node.attrs.id).slice('work_'.length);
    if (!/^\d+$/.test(workId) || seen.has(workId)) continue;
    const header = findFirst(node, (n) => n.tag === 'h4' && hasClass(n, 'heading')) || node;
    const titleLink =
      findFirst(
        header,
        (n) => n.tag === 'a' && /^\/works\/\d+/.test(String(n.attrs?.href || '')),
      ) ||
      findFirst(
        node,
        (n) => n.tag === 'a' && /^\/works\/\d+/.test(String(n.attrs?.href || '')),
      );
    const workTitle = titleLink ? textOf(titleLink) : '';
    const authors = uniqueList(
      findAll(header, (n) => n.tag === 'a' && relHas(n, 'author'))
        .map((n) => textOf(n))
        .filter(Boolean),
    );
    const fandomHeading = findFirst(node, (n) => n.tag === 'h5' && hasClass(n, 'fandoms'));
    const fandoms = fandomHeading
      ? uniqueList(findAll(fandomHeading, (n) => hasClass(n, 'tag')).map((n) => textOf(n)).filter(Boolean))
      : [];
    seen.add(workId);
    works.push({
      workId,
      title: workTitle || `Work ${workId}`,
      authors,
      fandoms,
    });
  }

  if (!works.length) {
    detectUnavailablePage(dom, pageText);
    throw new AppError('PARSE_ERROR', 'AO3 series page did not contain readable works.');
  }

  const nextPageUrl = findSeriesNextPageUrl(dom, pageUrl, seriesId);
  return { meta, works, nextPageUrl };
}
