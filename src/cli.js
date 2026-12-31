/**
 * ao3r CLI — human friendly on a TTY, JSON by default when piped so agents can
 * call it directly. All errors are typed and mapped to stable exit codes.
 */
import path from 'node:path';
import { APP_NAME, APP_VERSION, FETCH_MODES, resolveScraplingPython } from './config.js';
import { AppError, toAppError } from './errors.js';
import { parseWorkRef, parseAo3Target, isValidWorkId } from './url.js';
import { createRuntime } from './runtime.js';
import { checkScrapling } from './fetchers.js';
import { ensureServeEnvironment } from './environment.js';
import {
  exportWork,
  exportSeries,
  writeExportFile,
  seriesToMarkdown,
} from './exporter.js';
import { startServer } from './server.js';

const KNOWN_FLAGS = {
  json: { type: 'boolean' },
  help: { type: 'boolean' },
  version: { type: 'boolean' },
  refresh: { type: 'boolean' },
  'no-content': { type: 'boolean' },
  format: { type: 'string' },
  via: { type: 'string' },
  output: { type: 'string' },
  type: { type: 'string' },
  port: { type: 'string' },
  host: { type: 'string' },
  'data-dir': { type: 'string' },
};

const COMMAND_FLAGS = {
  read: new Set(['json', 'help', 'refresh', 'no-content', 'format', 'via', 'data-dir']),
  list: new Set(['json', 'help', 'format', 'data-dir']),
  show: new Set(['json', 'help', 'format', 'data-dir']),
  cat: new Set(['json', 'help', 'format', 'data-dir']),
  export: new Set(['json', 'help', 'format', 'output', 'type', 'data-dir']),
  status: new Set(['json', 'help', 'format', 'data-dir']),
  setup: new Set(['json', 'help', 'format', 'data-dir']),
  serve: new Set(['help', 'port', 'host', 'data-dir']),
  help: new Set(['help']),
  version: new Set(['help']),
};

export function helpText() {
  return `${APP_NAME} ${APP_VERSION} — personal low-frequency AO3 reader

Usage: ao3r <command> [options]

Commands:
  read <url|id>      Fetch (or load from cache) a single AO3 work or a series (syncs works in order)
  list               List saved works and series
  show <id>          Show metadata of a saved work
  cat <id>           Print saved chapter text as Markdown
  export <id>        Export a cached work/series as a complete TXT file (or MD)
  status             Show cache, channel and rate-limit status
  serve              Start the local WebUI (default http://127.0.0.1:4173)
  setup              Check the Scrapling runtime (run "npm run setup" to install)
  version            Print version

Options:
  -f, --format <fmt>   json | md | text (default: json when piped, md/text on TTY)
      --json            Shorthand for --format json
      --refresh         Re-fetch even when a cached copy exists (still rate-limited)
      --via <mode>      auto | stealthy | http (default: AO3R_FETCH_MODE or auto)
      --no-content      Omit content from "read --format json" output
      --output, -o <p>  Output file path for "export" (default: <title>.txt in cwd)
      --type <fmt>      Export file type: txt (default) | md
      --data-dir <dir>  Override AO3R_DATA_DIR / default ~/.ao3reader
      --port <n>        Port for serve (default 4173)
      --host <addr>     Host for serve (default 127.0.0.1)
  -h, --help            Show help

Scope: only archiveofourown.org/works/<id> single public works.
No search, listing, batch fetching, downloads, or login handling.
Rate limit: at least 6 seconds between outbound attempts, single concurrency,
429/403 enters a cooldown and never retries automatically.

Exit codes: 0 ok · 1 upstream/internal · 2 bad input/config · 3 rate limited ·
4 blocked · 5 not found · 6 login/restricted · 7 scrapling unavailable
`;
}

function parseArgs(tokens) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '--') {
      positional.push(...tokens.slice(i + 1));
      break;
    }
    if (token === '-h') {
      flags.help = true;
      continue;
    }
    if (token === '-f') {
      if (i + 1 >= tokens.length) throw new AppError('INVALID_ARGUMENT', '-f requires a format');
      flags.format = tokens[++i];
      continue;
    }
    if (token === '-o') {
      if (i + 1 >= tokens.length) throw new AppError('INVALID_ARGUMENT', '-o requires a file path');
      flags.output = tokens[++i];
      continue;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
      const inline = eq === -1 ? null : token.slice(eq + 1);
      const spec = KNOWN_FLAGS[name];
      if (!spec) throw new AppError('INVALID_ARGUMENT', `Unknown option "--${name}"`);
      if (spec.type === 'boolean') {
        if (inline !== null && !['true', 'false'].includes(inline)) {
          throw new AppError('INVALID_ARGUMENT', `Option "--${name}" expects true or false`);
        }
        flags[name] = inline === null ? true : inline === 'true';
      } else {
        if (inline !== null) {
          flags[name] = inline;
        } else {
          if (i + 1 >= tokens.length) {
            throw new AppError('INVALID_ARGUMENT', `Option "--${name}" requires a value`);
          }
          flags[name] = tokens[++i];
        }
      }
      continue;
    }
    if (token.startsWith('-')) {
      throw new AppError('INVALID_ARGUMENT', `Unknown option "${token}"`);
    }
    positional.push(token);
  }
  return { positional, flags };
}

function resolveFormat(flags, { ttyDefault, allowText = true }) {
  let format = flags.format || (flags.json ? 'json' : null);
  if (!format) format = ttyDefault;
  const allowed = allowText ? ['json', 'md', 'text'] : ['json', 'md'];
  if (!allowed.includes(format)) {
    throw new AppError('INVALID_ARGUMENT', `Format must be one of ${allowed.join(', ')}, got "${format}"`);
  }
  return format;
}

function writeOut(io, text) {
  io.stdout.write(text);
}

function writeErr(io, text) {
  io.stderr.write(text);
}

function formatAuthors(authors) {
  return Array.isArray(authors) && authors.length ? authors.join(', ') : 'Unknown';
}

function formatDate(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function humanWorkText(work) {
  const lines = [];
  lines.push(work.title || 'Untitled');
  lines.push(`作者: ${formatAuthors(work.authors)}`);
  if (work.fandoms?.length) lines.push(`Fandom: ${work.fandoms.join(' / ')}`);
  const stats = [];
  if (work.rating) stats.push(work.rating);
  if (work.words != null) stats.push(`${work.words} words`);
  if (work.chaptersText) stats.push(`chapters ${work.chaptersText}`);
  if (work.language) stats.push(work.language);
  if (stats.length) lines.push(stats.join(' · '));
  if (work.published || work.updated) {
    lines.push(`发布: ${work.published || '?'} · 更新: ${work.updated || work.published || '?'}`);
  }
  if (work.tags?.length) lines.push(`标签: ${work.tags.join(', ')}`);
  lines.push(`AO3: ${work.url}`);
  lines.push(`缓存: ${work.fetchedAt || '?'} 通过 ${work.fetchedVia || '?'}${work.fallback ? ' (fallback)' : ''}`);
  return `${lines.join('\n')}\n`;
}

function getRuntime(flags, io) {
  const env = { ...(io.env || process.env) };
  if (flags['data-dir']) env.AO3R_DATA_DIR = flags['data-dir'];
  return createRuntime(env);
}

function requireNoPositional(positional, command) {
  if (positional.length) {
    throw new AppError('INVALID_ARGUMENT', `${command} does not take positional arguments`);
  }
}

function requireOnePositional(positional, command) {
  if (positional.length !== 1) {
    throw new AppError('INVALID_ARGUMENT', `${command} requires exactly one <url|id> argument`);
  }
  return positional[0];
}

async function printError(io, error, format) {
  const appError = toAppError(error);
  if (format === 'json') {
    writeErr(io, `${JSON.stringify(appError.toResponseJSON())}\n`);
  } else {
    const retry = appError.retryAtMs
      ? ` (retry after ${new Date(appError.retryAtMs).toISOString()})`
      : '';
    writeErr(io, `error [${appError.code}]: ${appError.message}${retry}\n`);
  }
  return appError.exitCode;
}

function humanSeriesText(series, works = []) {
  const lines = [];
  lines.push(`系列：${series.title || 'Untitled Series'}`);
  lines.push(`作者: ${formatAuthors(series.creators)}`);
  const info = [];
  if (series.begun) info.push(`开始: ${series.begun}`);
  if (series.updated) info.push(`更新: ${series.updated}`);
  if (series.workIds?.length) info.push(`作品数: ${series.workIds.length}`);
  if (info.length) lines.push(info.join(' · '));
  lines.push(`AO3: ${series.url}`);
  lines.push(
    `缓存: ${formatDate(series.fetchedAt)} 通过 ${series.fetchedVia || '?'}${series.fallback ? ' (fallback)' : ''}`,
  );
  for (let i = 0; i < works.length; i += 1) {
    const work = works[i];
    lines.push(
      `  ${i + 1}. [${work.workId}] ${work.title} — ${formatAuthors(work.authors)}  [${work.words ?? '?'} words · ${work.chaptersText || work.chapterCount}]`,
    );
  }
  return `${lines.join('\n')}\n`;
}

async function runRead(positional, flags, io) {
  const format = resolveFormat(flags, { ttyDefault: io.stdout.isTTY ? 'md' : 'json' });
  if (flags.help) {
    writeOut(io, 'Usage: ao3r read <url|id> [--refresh] [--via auto|stealthy|http] [--format json|md|text] [--no-content]\n');
    return 0;
  }
  const target = requireOnePositional(positional, 'read');
  if (flags.via && !FETCH_MODES.includes(flags.via)) {
    throw new AppError('INVALID_ARGUMENT', `--via must be one of ${FETCH_MODES.join(', ')}`);
  }
  const runtime = getRuntime(flags, io);
  const result = await runtime.service.ensureTarget(target, {
    refresh: Boolean(flags.refresh),
    via: flags.via || null,
  });
  const { fromCache, fetchedVia, fallback } = result;

  if (format === 'json') {
    if (result.type === 'series') {
      const payload = {
        ok: true,
        type: 'series',
        fromCache,
        fetchedVia,
        fallback: Boolean(fallback),
        series: { ...result.series },
        works: result.works.map((work) => ({ ...work })),
      };
      if (flags['no-content']) {
        for (const work of payload.works) delete work.content;
      }
      writeOut(io, `${JSON.stringify(payload, null, 2)}\n`);
      return 0;
    }
    const work = result.work;
    const payload = {
      ok: true,
      type: 'work',
      fromCache,
      fetchedVia,
      fallback: Boolean(fallback),
      work: { ...work },
    };
    if (flags['no-content']) delete payload.work.content;
    writeOut(io, `${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }
  if (format === 'md') {
    if (result.type === 'series') {
      if (io.stdout.isTTY) {
        const note = fromCache ? '缓存命中' : `已抓取并保存（${fetchedVia}${fallback ? ' 降级' : ''}）`;
        writeErr(io, `[${APP_NAME}] ${note} · series #${result.series.seriesId} · ${result.series.title}\n`);
      }
      writeOut(io, seriesToMarkdown(result.series, result.works));
      return 0;
    }
    const work = result.work;
    if (io.stdout.isTTY) {
      const note = fromCache ? '缓存命中' : `已抓取并保存（${fetchedVia}${fallback ? ' 降级' : ''}）`;
      writeErr(io, `[${APP_NAME}] ${note} · work #${work.workId} · ${work.title}\n`);
    }
    writeOut(io, work.content.endsWith('\n') ? work.content : `${work.content}\n`);
    return 0;
  }
  if (result.type === 'series') {
    writeOut(io, humanSeriesText(result.series, result.works));
    writeOut(io, `导出: ao3r export ${result.series.url} -o <file.txt>\n`);
    return 0;
  }
  const work = result.work;
  writeOut(io, humanWorkText(work));
  writeOut(io, `正文: ${work.contentChars ?? work.content.length} 字符 · ${path.join(runtime.config.dataDir, 'works', work.workId, 'content.md')}\n`);
  return 0;
}

async function runList(positional, flags, io) {
  const format = resolveFormat(flags, { ttyDefault: io.stdout.isTTY ? 'text' : 'json' });
  if (flags.help) {
    writeOut(io, 'Usage: ao3r list [--format json|text]\n');
    return 0;
  }
  requireNoPositional(positional, 'list');
  const runtime = getRuntime(flags, io);
  const works = await runtime.service.listWorks();
  const series = await runtime.service.listSeries();
  if (format === 'json' || format === 'md') {
    writeOut(
      io,
      `${JSON.stringify({ ok: true, count: works.length, seriesCount: series.length, works, series }, null, 2)}\n`,
    );
    return 0;
  }
  if (!works.length && !series.length) {
    writeOut(io, '本地书架为空。先运行: ao3r read <AO3 work/series URL or id>\n');
    return 0;
  }
  const workMap = new Map(works.map((work) => [work.workId, work]));
  const groupedIds = new Set();
  for (const item of series) {
    writeOut(
      io,
      `系列 ${item.seriesId}  ${item.title} — ${formatAuthors(item.creators)}  [${item.workIds.length} works · ${item.stats?.words ?? '?'} words]  ${formatDate(item.fetchedAt)}\n`,
    );
    const ids = item.workIds || [];
    ids.forEach((workId, index) => {
      groupedIds.add(workId);
      const work = workMap.get(workId);
      writeOut(
        io,
        `  ${String(index + 1).padStart(2, ' ')}. ${workId}  ${work?.title || '(missing)'} — ${formatAuthors(work?.authors)}  [${work?.words ?? '?'} words · ${work?.chaptersText || '?'}]\n`,
      );
    });
  }
  for (const work of works) {
    if (groupedIds.has(work.workId)) continue;
    writeOut(
      io,
      `${work.workId}  ${work.title} — ${formatAuthors(work.authors)}  [${work.words ?? '?'} words · ${work.chaptersText || work.chapterCount}]  ${formatDate(work.fetchedAt)}\n`,
    );
  }
  return 0;
}

async function runShow(positional, flags, io) {
  const format = resolveFormat(flags, { ttyDefault: io.stdout.isTTY ? 'text' : 'json' });
  if (flags.help) {
    writeOut(io, 'Usage: ao3r show <id|url> [--format json|text]\n');
    return 0;
  }
  const target = requireOnePositional(positional, 'show');
  const ref = parseAo3Target(target);
  const runtime = getRuntime(flags, io);
  if (ref.type === 'series') {
    const data = await runtime.service.getSeries(ref.seriesId);
    if (!data) {
      throw new AppError(
        'NOT_FOUND',
        `Series ${ref.seriesId} is not cached yet. Run "ao3r read ${ref.sourceUrl}" first.`,
      );
    }
    if (format === 'json' || format === 'md') {
      writeOut(io, `${JSON.stringify({ ok: true, type: 'series', series: data.series }, null, 2)}\n`);
      return 0;
    }
    writeOut(io, humanSeriesText(data.series, data.works));
    return 0;
  }
  const work = await runtime.service.getWork(ref.workId);
  if (!work) {
    throw new AppError('NOT_FOUND', `Work ${ref.workId} is not cached yet. Run "ao3r read ${ref.workId}" first.`);
  }
  if (format === 'json' || format === 'md') {
    const meta = { ...work };
    delete meta.content;
    writeOut(io, `${JSON.stringify({ ok: true, type: 'work', work: meta }, null, 2)}\n`);
    return 0;
  }
  writeOut(io, humanWorkText(work));
  if (work.summary) writeOut(io, `\n摘要: ${work.summary}\n`);
  return 0;
}

async function runCat(positional, flags, io) {
  const requestedJson = flags.json || flags.format === 'json';
  const format = requestedJson ? 'json' : resolveFormat(flags, { ttyDefault: 'md' });
  if (flags.help) {
    writeOut(io, 'Usage: ao3r cat <id|url> [--json]\n');
    return 0;
  }
  const target = requireOnePositional(positional, 'cat');
  const ref = parseAo3Target(target);
  const runtime = getRuntime(flags, io);
  if (ref.type === 'series') {
    const data = await runtime.service.getSeries(ref.seriesId);
    if (!data) {
      throw new AppError(
        'NOT_FOUND',
        `Series ${ref.seriesId} is not cached yet. Run "ao3r read ${ref.sourceUrl}" first.`,
      );
    }
    const content = seriesToMarkdown(data.series, data.works);
    if (format === 'json') {
      writeOut(
        io,
        `${JSON.stringify({ ok: true, type: 'series', seriesId: ref.seriesId, content }, null, 2)}\n`,
      );
      return 0;
    }
    writeOut(io, content);
    return 0;
  }
  const content = await runtime.service.readContent(ref.workId);
  if (content == null) {
    throw new AppError('NOT_FOUND', `Work ${ref.workId} is not cached yet. Run "ao3r read ${ref.workId}" first.`);
  }
  if (format === 'json') {
    writeOut(io, `${JSON.stringify({ ok: true, workId: ref.workId, content }, null, 2)}\n`);
    return 0;
  }
  writeOut(io, content.endsWith('\n') ? content : `${content}\n`);
  return 0;
}

async function runExport(positional, flags, io) {
  const format = resolveFormat(flags, { ttyDefault: io.stdout.isTTY ? 'text' : 'json' });
  if (flags.help) {
    writeOut(
      io,
      'Usage: ao3r export <id|url> [--output <path>] [--type txt|md] [--format json|text]\n',
    );
    return 0;
  }
  const target = requireOnePositional(positional, 'export');
  const type = String(flags.type || 'txt').toLowerCase();
  if (type !== 'txt' && type !== 'md') {
    throw new AppError('INVALID_ARGUMENT', '--type must be txt or md');
  }
  const ref = parseAo3Target(target);
  const runtime = getRuntime(flags, io);

  if (ref.type === 'series') {
    const data = await runtime.service.getSeries(ref.seriesId);
    if (!data) {
      throw new AppError(
        'NOT_FOUND',
        `Series ${ref.seriesId} is not cached yet. Run "ao3r read ${ref.sourceUrl}" first.`,
      );
    }
    const exported = exportSeries(data.series, data.works, type);
    const targetPath = flags.output || exported.filename;
    const savedPath = await writeExportFile(targetPath, exported.content);
    const bytes = Buffer.byteLength(exported.content, 'utf8');
    if (format === 'json' || format === 'md') {
      writeOut(
        io,
        `${JSON.stringify(
          {
            ok: true,
            kind: 'series',
            seriesId: ref.seriesId,
            title: data.series.title,
            workCount: data.works.length,
            type: exported.format,
            path: savedPath,
            filename: exported.filename,
            bytes,
            chars: exported.content.length,
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }
    writeOut(
      io,
      `已导出系列 ${exported.format.toUpperCase()}（${data.works.length} 篇按顺序合并）: ${savedPath} (${bytes} 字节)\n`,
    );
    return 0;
  }

  const work = await runtime.service.getWork(ref.workId);
  if (!work) {
    throw new AppError('NOT_FOUND', `Work ${ref.workId} is not cached yet. Run "ao3r read ${ref.workId}" first.`);
  }
  const exported = exportWork(work, type);
  const targetPath = flags.output || exported.filename;
  const savedPath = await writeExportFile(targetPath, exported.content);
  const bytes = Buffer.byteLength(exported.content, 'utf8');
  if (format === 'json' || format === 'md') {
    writeOut(
      io,
      `${JSON.stringify(
        {
          ok: true,
          kind: 'work',
          workId: ref.workId,
          title: work.title,
          type: exported.format,
          path: savedPath,
          filename: exported.filename,
          bytes,
          chars: exported.content.length,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }
  writeOut(io, `已导出 ${exported.format.toUpperCase()}: ${savedPath} (${bytes} 字节)\n`);
  return 0;
}

async function runStatus(positional, flags, io) {
  const format = resolveFormat(flags, { ttyDefault: io.stdout.isTTY ? 'text' : 'json' });
  if (flags.help) {
    writeOut(io, 'Usage: ao3r status [--format json|text]\n');
    return 0;
  }
  requireNoPositional(positional, 'status');
  const runtime = getRuntime(flags, io);
  const status = await runtime.service.status();
  if (format === 'json' || format === 'md') {
    writeOut(io, `${JSON.stringify({ ok: true, ...status }, null, 2)}\n`);
    return 0;
  }
  const limiter = status.limiter;
  const lines = [
    `数据目录: ${status.dataDir}`,
    `已保存作品: ${status.worksCount} · 系列: ${status.seriesCount ?? 0}`,
    `抓取模式: ${status.fetchMode}`,
    `限频间隔: ${Math.round(limiter.minIntervalMs / 1000)} 秒 · 冷却期: ${Math.round(limiter.cooldownMs / 1000)} 秒`,
    limiter.coolingDown
      ? `冷却中（${limiter.cooldownCode}）至 ${limiter.cooldownUntil}`
      : limiter.retryAfterMs > 0
        ? `限频等待 ${Math.ceil(limiter.retryAfterMs / 1000)} 秒（下一次可抓取: ${limiter.nextAllowedAt}）`
        : '当前可发起下一次抓取',
    `stealthy 通道: ${status.channels.stealthy.available ? '可用' : '不可用'}（Scrapling StealthyFetcher · python: ${status.channels.stealthy.python}）`,
    `http 通道: ${status.channels.http.available ? '可用' : '不可用'}（Scrapling Fetcher · TLS impersonation）`,
  ];
  writeOut(io, `${lines.join('\n')}\n`);
  return 0;
}

async function runSetup(positional, flags, io) {
  const format = resolveFormat(flags, { ttyDefault: io.stdout.isTTY ? 'text' : 'json' });
  if (flags.help) {
    writeOut(io, 'Usage: ao3r setup [--format json|text]\n');
    return 0;
  }
  requireNoPositional(positional, 'setup');
  const runtime = getRuntime(flags, io);
  const result = await checkScrapling(runtime.config);
  const payload = {
    ok: true,
    available: true,
    scraplingVersion: result.scraplingVersion,
    python: result.python,
    bridgePython: resolveScraplingPython(runtime.config),
    script: runtime.config.scraplingScript,
  };
  if (result.browser) {
    payload.browser = {
      mode: result.browser.mode,
      available: Boolean(result.browser.available),
    };
  }
  if (format === 'json' || format === 'md') {
    writeOut(io, `${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }
  const browserText = result.browser
    ? `\n浏览器: ${result.browser.mode === 'bundled' ? 'bundled Chromium' : 'Google Chrome'} ${result.browser.available ? '可用' : '缺失'}`
    : '';
  writeOut(
    io,
    `Scrapling 可用: v${result.scraplingVersion} · Python ${result.python}\n桥接解释器: ${resolveScraplingPython(runtime.config)}\n脚本: ${runtime.config.scraplingScript}${browserText}\n`,
  );
  return 0;
}

async function runServe(positional, flags, io) {
  if (flags.help) {
    writeOut(io, 'Usage: ao3r serve [--port 4173] [--host 127.0.0.1]\n');
    return 0;
  }
  requireNoPositional(positional, 'serve');
  let port;
  if (flags.port !== undefined) {
    port = Number(flags.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new AppError('INVALID_ARGUMENT', '--port must be an integer in [0, 65535]');
    }
  }
  const runtime = getRuntime(flags, io);
  await ensureServeEnvironment(runtime.config, {
    env: io.env || process.env,
    log: (text) => writeOut(io, text),
    warn: (text) => writeErr(io, text),
  });
  const { server, url } = await startServer({
    service: runtime.service,
    config: runtime.config,
    port,
    host: flags.host,
  });
  writeOut(io, `AO3Reader WebUI: ${url}\nData dir: ${runtime.config.dataDir}\n`);
  await new Promise((resolve) => {
    let closing = false;
    const stop = () => {
      if (closing) return;
      closing = true;
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  return 0;
}

export async function runCli(argv, io = {}) {
  const context = {
    env: io.env || process.env,
    stdout: io.stdout || process.stdout,
    stderr: io.stderr || process.stderr,
  };
  const tokens = [...argv];
  let errorFormat = 'text';
  try {
    if (!tokens.length || tokens[0] === '--help' || tokens[0] === '-h') {
      writeOut(context, helpText());
      return 0;
    }
    if (tokens[0] === '--version' || tokens[0] === '-V') {
      writeOut(context, `${APP_VERSION}\n`);
      return 0;
    }
    const command = tokens[0];
    const { positional, flags } = parseArgs(tokens.slice(1));
    const explicitFormat = flags.format || (flags.json ? 'json' : null);
    errorFormat = explicitFormat || (context.stdout.isTTY ? 'text' : 'json');

    if (flags.version) {
      writeOut(context, `${APP_VERSION}\n`);
      return 0;
    }
    const allowedFlags = COMMAND_FLAGS[command];
    if (!allowedFlags) {
      throw new AppError('INVALID_ARGUMENT', `Unknown command "${command}". Run "ao3r --help".`);
    }
    for (const name of Object.keys(flags)) {
      if (!allowedFlags.has(name)) {
        throw new AppError('INVALID_ARGUMENT', `Option "--${name}" is not valid for "${command}"`);
      }
    }

    switch (command) {
      case 'read':
        return await runRead(positional, flags, context);
      case 'list':
        return await runList(positional, flags, context);
      case 'show':
        return await runShow(positional, flags, context);
      case 'cat':
        return await runCat(positional, flags, context);
      case 'export':
        return await runExport(positional, flags, context);
      case 'status':
        return await runStatus(positional, flags, context);
      case 'setup':
        return await runSetup(positional, flags, context);
      case 'serve':
        return await runServe(positional, flags, context);
      case 'help':
        writeOut(context, helpText());
        return 0;
      case 'version':
        writeOut(context, `${APP_VERSION}\n`);
        return 0;
      default:
        throw new AppError('INVALID_ARGUMENT', `Unknown command "${command}"`);
    }
  } catch (error) {
    return await printError(context, error, errorFormat);
  }
}
