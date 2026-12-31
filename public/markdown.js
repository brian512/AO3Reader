/**
 * Tiny safe Markdown renderer for the chapter text produced by our parser.
 * Everything is HTML-escaped first; only a fixed set of tags is generated.
 */
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

export function renderInline(raw) {
  const codeSpans = [];
  let text = escapeHtml(raw);
  text = text.replace(/`([^`]+)`/g, (_, code) => {
    codeSpans.push(code);
    return `\u0000C${codeSpans.length - 1}\u0000`;
  });
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
  text = text.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  text = text.replace(/\u0000C(\d+)\u0000/g, (_, index) => `<code>${codeSpans[Number(index)]}</code>`);
  return text;
}

function splitTableRow(line) {
  const trimmed = line.trim();
  const inner = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed;
  const withoutTrailing = inner.endsWith('|') ? inner.slice(0, -1) : inner;
  return withoutTrailing.split(/(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, '|').trim());
}

function isSeparatorRow(cells) {
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function renderTable(rows) {
  const parsed = rows.map(splitTableRow);
  const hasHeader = parsed.length > 1 && isSeparatorRow(parsed[1]);
  let html = '<div class="table-wrap"><table>';
  let start = 0;
  if (hasHeader) {
    html += `<thead><tr>${parsed[0].map((cell) => `<th>${renderInline(cell)}</th>`).join('')}</tr></thead>`;
    start = 2;
  }
  html += '<tbody>';
  for (let r = start; r < parsed.length; r += 1) {
    if (isSeparatorRow(parsed[r])) continue;
    html += `<tr>${parsed[r].map((cell) => `<td>${renderInline(cell)}</td>`).join('')}</tr>`;
  }
  html += '</tbody></table></div>';
  return html;
}

const BLOCK_STARTER = /^(#{1,6})\s+|^---+\s*$|^>|^\|.*\|\s*$|^\s*[-*]\s+|^\s*\d+\.\s+/;

export function renderMarkdown(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const html = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = Math.min(6, heading[1].length + 1);
      html.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      i += 1;
      continue;
    }

    if (/^---+\s*$/.test(line)) {
      html.push('<hr>');
      i += 1;
      continue;
    }

    if (line.startsWith('>') && (line.length === 1 || line.startsWith('> '))) {
      const buffer = [];
      while (i < lines.length && lines[i].startsWith('>') && (lines[i].length === 1 || lines[i].startsWith('> '))) {
        buffer.push(lines[i].length === 1 ? '' : lines[i].slice(2));
        i += 1;
      }
      html.push(`<blockquote>${renderMarkdown(buffer.join('\n'))}</blockquote>`);
      continue;
    }

    if (/^\|.*\|\s*$/.test(line)) {
      const rows = [];
      while (i < lines.length && /^\|.*\|\s*$/.test(lines[i])) {
        rows.push(lines[i]);
        i += 1;
      }
      html.push(renderTable(rows));
      continue;
    }

    const unordered = /^\s*[-*]\s+/.test(line);
    const ordered = /^\s*\d+\.\s+/.test(line);
    if (unordered || ordered) {
      const itemRe = ordered ? /^\s*\d+\.\s+/ : /^\s*[-*]\s+/;
      const items = [];
      while (i < lines.length && itemRe.test(lines[i])) {
        items.push(lines[i].replace(itemRe, ''));
        i += 1;
      }
      const tag = ordered ? 'ol' : 'ul';
      html.push(`<${tag}>${items.map((item) => `<li>${renderInline(item)}</li>`).join('')}</${tag}>`);
      continue;
    }

    const paragraph = [];
    while (i < lines.length && lines[i].trim() && !BLOCK_STARTER.test(lines[i])) {
      paragraph.push(lines[i]);
      i += 1;
    }
    if (paragraph.length) {
      html.push(`<p>${renderInline(paragraph.join('\n')).replace(/\n/g, '<br>')}</p>`);
    } else {
      // Defensive: a line matched a block starter we did not consume above.
      html.push(`<p>${renderInline(line)}</p>`);
      i += 1;
    }
  }

  return html.join('\n');
}
