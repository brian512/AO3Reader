/**
 * Local content cache.
 *
 * Layout under <dataDir>/works/<workId>/:
 *   meta.json   structured metadata + fetch provenance
 *   content.md  chapter text as Markdown
 *
 * Both files are written atomically (temp file + rename), content first so a
 * meta.json only exists once its content.md is complete.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.js';
import { isValidWorkId, isValidSeriesId } from './url.js';

const SCHEMA_VERSION = 1;

async function writeAtomic(filePath, data) {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, data, 'utf8');
  await fs.rename(tmpPath, filePath);
}

export function createCache(dataDir) {
  const worksDir = path.join(dataDir, 'works');
  const seriesDir = path.join(dataDir, 'series');

  function workDir(workId) {
    if (!isValidWorkId(workId)) {
      throw new AppError('INVALID_ARGUMENT', `Invalid work id: "${workId}"`);
    }
    return path.join(worksDir, String(workId));
  }

  function seriesDirFor(seriesId) {
    if (!isValidSeriesId(seriesId)) {
      throw new AppError('INVALID_ARGUMENT', `Invalid series id: "${seriesId}"`);
    }
    return path.join(seriesDir, String(seriesId));
  }

  async function get(workId) {
    const dir = workDir(workId);
    let metaRaw;
    try {
      metaRaw = await fs.readFile(path.join(dir, 'meta.json'), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    let meta;
    try {
      meta = JSON.parse(metaRaw);
    } catch (error) {
      throw new AppError('CACHE_CORRUPT', `Cached metadata for work ${workId} is not valid JSON`, {
        cause: error,
      });
    }
    if (!meta || typeof meta !== 'object' || meta.workId !== String(workId)) {
      throw new AppError('CACHE_CORRUPT', `Cached metadata for work ${workId} is invalid`);
    }
    let content = '';
    try {
      content = await fs.readFile(path.join(dir, meta.contentFile || 'content.md'), 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      throw new AppError('CACHE_CORRUPT', `Cached content for work ${workId} is missing`, {
        cause: error,
      });
    }
    return { meta, content };
  }

  async function save(meta, contentMarkdown) {
    const workId = String(meta.workId || '');
    const dir = workDir(workId);
    await fs.mkdir(dir, { recursive: true });
    const record = {
      schemaVersion: SCHEMA_VERSION,
      ...meta,
      workId,
      contentFile: meta.contentFile || 'content.md',
      contentChars: String(contentMarkdown || '').length,
    };
    await writeAtomic(path.join(dir, record.contentFile), String(contentMarkdown || ''));
    await writeAtomic(path.join(dir, 'meta.json'), `${JSON.stringify(record, null, 2)}\n`);
    return record;
  }

  async function list() {
    let entries = [];
    try {
      entries = await fs.readdir(worksDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const metas = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !isValidWorkId(entry.name)) continue;
      try {
        const metaRaw = await fs.readFile(path.join(worksDir, entry.name, 'meta.json'), 'utf8');
        const meta = JSON.parse(metaRaw);
        if (meta && typeof meta === 'object' && String(meta.workId) === entry.name) metas.push(meta);
      } catch {
        // Skip incomplete or corrupt entries when listing; get(id) reports details.
      }
    }
    metas.sort((a, b) => String(b.fetchedAt || '').localeCompare(String(a.fetchedAt || '')));
    return metas;
  }

  async function has(workId) {
    try {
      await fs.access(path.join(workDir(workId), 'meta.json'));
      return true;
    } catch {
      return false;
    }
  }

  async function getSeries(seriesId) {
    const dir = seriesDirFor(seriesId);
    let raw;
    try {
      raw = await fs.readFile(path.join(dir, 'meta.json'), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    let meta;
    try {
      meta = JSON.parse(raw);
    } catch (error) {
      throw new AppError('CACHE_CORRUPT', `Cached series metadata for ${seriesId} is not valid JSON`, {
        cause: error,
      });
    }
    if (
      !meta ||
      typeof meta !== 'object' ||
      meta.seriesId !== String(seriesId) ||
      !Array.isArray(meta.workIds)
    ) {
      throw new AppError('CACHE_CORRUPT', `Cached series metadata for ${seriesId} is invalid`);
    }
    return meta;
  }

  async function saveSeries(meta) {
    const seriesId = String(meta.seriesId || '');
    const dir = seriesDirFor(seriesId);
    await fs.mkdir(dir, { recursive: true });
    const record = {
      schemaVersion: SCHEMA_VERSION,
      ...meta,
      seriesId,
    };
    await writeAtomic(path.join(dir, 'meta.json'), `${JSON.stringify(record, null, 2)}\n`);
    return record;
  }

  async function listSeries() {
    let entries = [];
    try {
      entries = await fs.readdir(seriesDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const list = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !isValidSeriesId(entry.name)) continue;
      try {
        const raw = await fs.readFile(path.join(seriesDir, entry.name, 'meta.json'), 'utf8');
        const meta = JSON.parse(raw);
        if (meta && typeof meta === 'object' && String(meta.seriesId) === entry.name) {
          list.push(meta);
        }
      } catch {
        // Skip corrupt series entries when listing; getSeries reports details.
      }
    }
    list.sort((a, b) => String(b.fetchedAt || '').localeCompare(String(a.fetchedAt || '')));
    return list;
  }

  function dirFor(workId) {
    return workDir(workId);
  }

  return {
    worksDir,
    seriesDir,
    get,
    save,
    list,
    has,
    dirFor,
    workDir,
    getSeries,
    saveSeries,
    listSeries,
    seriesDirFor,
  };
}
